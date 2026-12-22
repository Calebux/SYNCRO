/**
 * Reserve / commit / release for a metered call (Issue #1441).
 *
 * Allowance is held at admission against an upper bound, then settled against
 * the actual. Holding at admission is what stops two concurrent calls each
 * passing a check the other is about to invalidate.
 *
 * Expiry releases rather than charges: with neither commit nor release we do
 * not know the upstream call happened, and billing unproven work is the worse
 * error.
 */

import type { Principal } from './policy';
import { OverageError } from './errors';

export type ReservationState = 'held' | 'committed' | 'released' | 'expired';

export interface Reservation {
  id: string;
  principal: Principal;
  route: string;
  upperBound: number;
  state: ReservationState;
  expiresAt: number;
}

export interface AllowanceStore {
  limitFor(principal: Principal): number;
  usedBy(principal: Principal): number;
  /** Must be idempotent per reservation id. */
  recordUsage(principal: Principal, amount: number, reservationId: string): void;
}

export const DEFAULT_RESERVATION_TIMEOUT_MS = 60_000;

let counter = 0;

export class ReservationLedger {
  private readonly holds = new Map<string, Reservation>();

  constructor(
    private readonly store: AllowanceStore,
    private readonly timeoutMs = DEFAULT_RESERVATION_TIMEOUT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Limit minus committed usage minus outstanding holds. */
  availableFor(principal: Principal): number {
    let holds = 0;
    for (const r of this.holds.values()) {
      if (r.state === 'held' && r.principal === principal) holds += r.upperBound;
    }
    return Math.max(0, this.store.limitFor(principal) - this.store.usedBy(principal) - holds);
  }

  reserve(principal: Principal, route: string, upperBound: number): Reservation {
    if (!Number.isFinite(upperBound) || upperBound <= 0) {
      throw new RangeError(`upperBound must be positive, received ${upperBound}`);
    }
    this.sweep();
    const available = this.availableFor(principal);
    if (upperBound > available) {
      // OverageError, not a bare Error, so the gateway can map this to an
      // out-of-funds rejection — distinguishable from "slow down" (#1447).
      throw new OverageError(
        `Insufficient allowance: needed ${upperBound}, ${available} available`,
        available,
        upperBound,
        this.store.limitFor(principal),
      );
    }
    const r: Reservation = {
      id: `rsv_${(counter += 1).toString(36)}`,
      principal,
      route,
      upperBound,
      state: 'held',
      expiresAt: this.now() + this.timeoutMs,
    };
    this.holds.set(r.id, r);
    return { ...r };
  }

  /** Settles against real usage, releasing the unused difference. */
  commit(id: string, actual: number): { charged: number; released: number } {
    const r = this.requireHeld(id);
    if (!Number.isFinite(actual) || actual < 0 || actual > r.upperBound) {
      throw new RangeError(`actual must be within [0, ${r.upperBound}], got ${actual}`);
    }
    r.state = 'committed';
    this.store.recordUsage(r.principal, actual, r.id);
    return { charged: actual, released: r.upperBound - actual };
  }

  /**
   * Mid-stream top-up: grow a held hold, re-checking headroom first.
   *
   * A streaming call can outrun the upper bound it reserved at admission. The
   * gateway answers by asking the client for more state and extending the
   * hold; extending re-applies the admission rule — the extra units must fit
   * inside the principal's remaining allowance — so a top-up can never create
   * an over-commit that `reserve` would have refused. Expiry is refreshed too,
   * so a long stream is not swept mid-response for a TTL it was never going to
   * fit inside.
   */
  extend(id: string, additionalUnits: number): { reservedUnits: number; added: number } {
    const r = this.requireHeld(id);
    if (!Number.isFinite(additionalUnits) || additionalUnits <= 0) {
      throw new RangeError(`additionalUnits must be positive, received ${additionalUnits}`);
    }
    const available = this.availableFor(r.principal);
    if (additionalUnits > available) {
      // Same error type as an admission refusal: the caller maps it to the
      // same "out of funds" rejection and terminates the stream gracefully.
      throw new OverageError(
        `Insufficient allowance to extend: needed ${additionalUnits}, ${available} available`,
        available,
        additionalUnits,
        this.store.limitFor(r.principal),
      );
    }
    r.upperBound += additionalUnits;
    r.expiresAt = this.now() + this.timeoutMs;
    return { reservedUnits: r.upperBound, added: additionalUnits };
  }

  /** Returns the whole hold, recording no usage — a failed call is not a cheap call. */
  release(id: string): void {
    this.requireHeld(id).state = 'released';
  }

  /** Releases every hold past its expiry. Called automatically by `reserve`. */
  sweep(): Reservation[] {
    const now = this.now();
    const expired: Reservation[] = [];
    for (const r of this.holds.values()) {
      if (r.state === 'held' && r.expiresAt <= now) {
        r.state = 'expired';
        expired.push({ ...r });
      }
    }
    return expired;
  }

  /** Interval sweeper, for holds that would otherwise sit through a quiet period. */
  startSweeper(intervalMs = this.timeoutMs): () => void {
    const t = setInterval(() => this.sweep(), intervalMs);
    (t as { unref?: () => void }).unref?.();
    return () => clearInterval(t);
  }

  get(id: string): Reservation | undefined {
    return this.holds.get(id);
  }

  /** Sweeps first, so a late commit fails loudly instead of mis-billing. */
  private requireHeld(id: string): Reservation {
    this.sweep();
    const r = this.holds.get(id);
    if (!r || r.state !== 'held') {
      throw new Error(`Reservation ${id} is ${r?.state ?? 'unknown'}, not held`);
    }
    return r;
  }
}
