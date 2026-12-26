import { randomUUID } from 'node:crypto';

/**
 * Principal-wide daily spending cap.
 *
 * All internal monetary accounting uses integer stroops.
 * 1 USDC = 10,000,000 stroops.
 */
export const PRINCIPAL_DAILY_CAP_EXCEEDED = 'principal_daily_cap_exceeded';

const STROOPS_PER_USDC = 10_000_000n;

export class PrincipalCapError extends Error {
  readonly code = PRINCIPAL_DAILY_CAP_EXCEEDED;

  constructor(
    public readonly principal: string,
    public readonly remainingUsdc: number,
    public readonly requiredUsdc: number,
  ) {
    super(
      `principal daily cap exceeded (${PRINCIPAL_DAILY_CAP_EXCEEDED}): ` +
        `remaining ${remainingUsdc.toFixed(7)} USDC, required ${requiredUsdc.toFixed(7)} USDC`,
    );
  }
}

export interface PrincipalCapPersistedState {
  limits: Array<{ principal: string; stroops: string }>;
  spend: Array<{ principal: string; day: string; stroops: string }>;
  reservations: Array<{
    id: string;
    principal: string;
    day: string;
    stroops: string;
  }>;
}

interface SpendBucket {
  day: string;
  stroops: bigint;
}

interface PrincipalReservation {
  id: string;
  principal: string;
  day: string;
  stroops: bigint;
}

function dayKeyUtc(nowMs: number): string {
  const date = new Date(nowMs);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function toStroops(amountUsdc: number): bigint {
  if (!Number.isFinite(amountUsdc) || amountUsdc <= 0) return 0n;
  return BigInt(Math.round(amountUsdc * Number(STROOPS_PER_USDC)));
}

function toUsdc(stroops: bigint): number {
  return Number(stroops) / Number(STROOPS_PER_USDC);
}

export class PrincipalAggregateCap {
  private readonly limits = new Map<string, bigint>();
  private readonly spend = new Map<string, SpendBucket>();
  private readonly reservations = new Map<string, PrincipalReservation>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  setDailyLimit(principal: string, amountUsdc: number): void {
    if (!Number.isFinite(amountUsdc) || amountUsdc <= 0 || amountUsdc > 1_000_000) {
      throw new Error('principal daily limit must be greater than zero');
    }

    this.limits.set(principal, toStroops(amountUsdc));
  }

  clearDailyLimit(principal: string): void {
    this.limits.delete(principal);
    this.spend.delete(principal);

    for (const [id, reservation] of this.reservations) {
      if (reservation.principal === principal) this.reservations.delete(id);
    }
  }

  clear(): void {
    this.limits.clear();
    this.spend.clear();
    this.reservations.clear();
  }

  remainingUsdc(principal: string): number | null {
    const limit = this.limits.get(principal);
    if (limit === undefined) return null;

    return toUsdc(limit - this.spentToday(principal) - this.reservedToday(principal));
  }

  spentUsdc(principal: string): number | null {
    if (!this.limits.has(principal)) return null;
    return toUsdc(this.spentToday(principal));
  }

  limitUsdc(principal: string): number | null {
    const limit = this.limits.get(principal);
    return limit === undefined ? null : toUsdc(limit);
  }

  checkAdmission(principal: string, amountUsdc: number): void {
    const limit = this.limits.get(principal);
    if (limit === undefined || !Number.isFinite(amountUsdc) || amountUsdc <= 0) return;

    const required = toStroops(amountUsdc);
    const remaining = limit - this.spentToday(principal) - this.reservedToday(principal);

    if (required > remaining) {
      throw new PrincipalCapError(principal, toUsdc(remaining), toUsdc(required));
    }
  }

  /**
   * Atomically checks available budget and holds it for an in-flight request.
   * JavaScript executes this synchronous operation without interleaving.
   */
  reserve(principal: string, amountUsdc: number): string | null {
    if (!this.limits.has(principal) || !Number.isFinite(amountUsdc) || amountUsdc <= 0) {
      return null;
    }

    this.checkAdmission(principal, amountUsdc);

    const reservation: PrincipalReservation = {
      id: randomUUID(),
      principal,
      day: dayKeyUtc(this.now()),
      stroops: toStroops(amountUsdc),
    };

    this.reservations.set(reservation.id, reservation);
    return reservation.id;
  }

  /** Convert a held reservation into actual daily spending. */
  commit(reservationId: string, actualAmountUsdc: number): void {
    const reservation = this.reservations.get(reservationId);
    if (!reservation) return;

    if (!Number.isFinite(actualAmountUsdc) || actualAmountUsdc < 0) {
      throw new Error('actual principal spend must be a non-negative finite amount');
    }

    const actual = toStroops(actualAmountUsdc);
    if (actual > reservation.stroops) {
      throw new Error('actual principal spend exceeds reserved amount');
    }

    this.reservations.delete(reservationId);


    const bucket = this.bucket(reservation.principal);
    bucket.stroops += actual;
  }

  /** Release a held reservation without recording spending. */
  release(reservationId: string): void {
    this.reservations.delete(reservationId);
  }

  /** Legacy direct spend recording. */
  recordSpend(principal: string, amountUsdc: number): void {
    if (!this.limits.has(principal) || !Number.isFinite(amountUsdc) || amountUsdc <= 0) return;

    const bucket = this.bucket(principal);
    bucket.stroops += toStroops(amountUsdc);
  }

  /** Export JSON-safe state for the agent-console persistence store. */
  exportState(): PrincipalCapPersistedState {
    return {
      limits: [...this.limits].map(([principal, stroops]) => ({
        principal,
        stroops: stroops.toString(),
      })),
      spend: [...this.spend].map(([principal, bucket]) => ({
        principal,
        day: bucket.day,
        stroops: bucket.stroops.toString(),
      })),
      reservations: [...this.reservations.values()].map((reservation) => ({
        ...reservation,
        stroops: reservation.stroops.toString(),
      })),
    };
  }

  /** Restore JSON-safe state from the agent-console persistence store. */
  restoreState(state: PrincipalCapPersistedState | undefined): void {
    this.clear();
    if (!state) return;

    for (const item of state.limits ?? []) {
      this.limits.set(item.principal, BigInt(item.stroops));
    }

    for (const item of state.spend ?? []) {
      this.spend.set(item.principal, {
        day: item.day,
        stroops: BigInt(item.stroops),
      });
    }

    for (const item of state.reservations ?? []) {
      this.reservations.set(item.id, {
        ...item,
        stroops: BigInt(item.stroops),
      });
    }
  }

  private bucket(principal: string): SpendBucket {
    const today = dayKeyUtc(this.now());
    const existing = this.spend.get(principal);

    if (existing && existing.day === today) return existing;

    const fresh = { day: today, stroops: 0n };
    this.spend.set(principal, fresh);
    return fresh;
  }

  private spentToday(principal: string): bigint {
    return this.bucket(principal).stroops;
  }

  private reservedToday(principal: string): bigint {
    const today = dayKeyUtc(this.now());
    let total = 0n;

    for (const reservation of this.reservations.values()) {
      if (reservation.principal === principal && reservation.day === today) {
        total += reservation.stroops;
      }
    }

    return total;
  }
}

export const principalAggregateCap = new PrincipalAggregateCap();
