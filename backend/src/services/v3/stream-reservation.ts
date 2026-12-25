/**
 * backend/src/services/v3/stream-reservation.ts
 *
 * Cutting off a streaming response when its reservation is exhausted — the
 * streaming follow-up to unit metering (#1446).
 *
 * A buffered paid call is easy to bill: the whole body is in hand, so the
 * extractor runs once and the reservation settles against the measured total.
 * A streamed response is not. Units arrive incrementally, so the gateway has
 * to meter as it forwards and answer one question before every chunk: does
 * the reservation still cover this?
 *
 * Three answers, and only three:
 *
 *   1. forward            — the reservation covers the chunk with room left.
 *   2. forward_then_top_up — the chunk still fits, but the hold is (nearly)
 *                            exhausted, so a top-up is requested proactively
 *                            while the chunk goes out.
 *   3. hold_for_top_up     — the chunk would overrun the hold. It is NOT
 *                            forwarded. The gateway emits a top-up frame and
 *                            waits (bounded) for the client to supply fresh
 *                            channel state covering the additional units.
 *
 * If the client tops up, the hold is extended and the held chunk goes out. If
 * the client declines, or the top-up deadline passes, or admission rejects the
 * new state, the stream terminates gracefully: the held chunk is dropped, a
 * terminator frame carrying the final receipt is written, and the reservation
 * settles against exactly the units that were delivered. Never the reservation
 * bound, and never more than was served.
 *
 * This module is deliberately dependency-free (no config, no logger, no
 * stores) so the metering semantics can be unit-tested and reused by any
 * transport that can emit frames and iterate chunks.
 */

/** Content type of a metered gateway stream (newline-delimited JSON frames). */
export const STREAM_CONTENT_TYPE = 'application/x-ndjson; charset=utf-8';

/** How long a stream waits for a mid-stream top-up before terminating. */
export const DEFAULT_TOP_UP_DEADLINE_MS = 30_000;

/** Path a client POSTs a top-up proof to, for the reservation in flight. */
export const streamTopUpPath = (reservationId: string): string =>
  `/api/v3/gateway/stream/${reservationId}/topup`;

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

export interface StreamChunkFrame {
  type: 'chunk';
  /** How `data` is encoded: raw UTF-8 text, base64 (binary), or JSON. */
  encoding: 'utf8' | 'base64' | 'json';
  data: string;
}

export interface StreamTopUpRequiredFrame {
  type: 'topup_required';
  /** Identifies this specific request; the client echoes it on the top-up. */
  topUpId: string;
  reservationId: string;
  unitName: string;
  deliveredUnits: number;
  reservedUnits: number;
  additionalUnits: number;
  additionalAmount: number;
  settlementAsset: string;
  deadlineEpochMs: number;
  topUpPath: string;
}

export interface StreamCompletedFrame {
  type: 'completed';
  reservationId: string;
  unitName: string;
  deliveredUnits: number;
  chargedUnits: number;
  chargedAmount: number;
  receipt: Record<string, unknown>;
}

export interface StreamTerminatedFrame {
  type: 'terminated';
  reservationId: string;
  unitName: string;
  reason: 'reservation_exhausted' | 'client_disconnected' | 'upstream_error';
  deliveredUnits: number;
  chargedUnits: number;
  chargedAmount: number;
  receipt: Record<string, unknown> | null;
}

export type StreamFrame =
  | StreamChunkFrame
  | StreamTopUpRequiredFrame
  | StreamCompletedFrame
  | StreamTerminatedFrame;

/** One NDJSON frame per line; the client splits on `\n` and parses each. */
export function encodeStreamFrame(frame: StreamFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

/** Wrap a forwarded upstream chunk in its envelope frame. */
export function encodeChunkFrame(chunk: unknown): StreamChunkFrame {
  if (typeof chunk === 'string') {
    return { type: 'chunk', encoding: 'utf8', data: chunk };
  }
  if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
    return {
      type: 'chunk',
      encoding: 'base64',
      data: Buffer.from(chunk as Uint8Array).toString('base64'),
    };
  }
  return { type: 'chunk', encoding: 'json', data: JSON.stringify(chunk) };
}

// ---------------------------------------------------------------------------
// Per-chunk unit counting
// ---------------------------------------------------------------------------

/** Heuristic token estimate when a chunk carries no explicit usage field:
 *  roughly four bytes of UTF-8 per token. */
export function estimateTokensFromByteLength(byteLength: number): number {
  return Math.max(1, Math.ceil(byteLength / 4));
}

function finiteNonNegativeNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  return null;
}

function tokenCountFromRecord(record: Record<string, unknown>): number | null {
  const direct =
    finiteNonNegativeNumber(record.tokens) ?? finiteNonNegativeNumber(record.delta_tokens);
  if (direct !== null) return direct;
  const usage = record.usage;
  if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
    const usageRecord = usage as Record<string, unknown>;
    return (
      finiteNonNegativeNumber(usageRecord.total_tokens) ??
      finiteNonNegativeNumber(usageRecord.totalTokens)
    );
  }
  return null;
}

function tokenCountFromText(text: string): number | null {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const payload = line.startsWith('data:') ? line.slice('data:'.length).trim() : line;
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const count = tokenCountFromRecord(parsed as Record<string, unknown>);
        if (count !== null) return count;
      }
    } catch {
      // Not JSON — fall through to the byte-length estimate.
    }
  }
  return null;
}

/** Units in one stream chunk for a token-billed route. */
export function countTokensInChunk(chunk: unknown): number {
  if (typeof chunk === 'string') {
    return tokenCountFromText(chunk) ?? estimateTokensFromByteLength(Buffer.byteLength(chunk));
  }
  if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
    return estimateTokensFromByteLength((chunk as Uint8Array).length);
  }
  if (chunk && typeof chunk === 'object' && !Array.isArray(chunk)) {
    const count = tokenCountFromRecord(chunk as Record<string, unknown>);
    if (count !== null) return count;
    return estimateTokensFromByteLength(Buffer.byteLength(JSON.stringify(chunk)));
  }
  return 0;
}

function chunkByteLength(chunk: unknown): number {
  if (typeof chunk === 'string') return Buffer.byteLength(chunk);
  if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
    return (chunk as Uint8Array).length;
  }
  if (chunk && typeof chunk === 'object') return Buffer.byteLength(JSON.stringify(chunk));
  return 0;
}

export interface StreamMeterRouteConfig {
  unitName: string;
  unitPrice: number;
  /** Upper-bound integer units reserved upfront. */
  reservationBound: number;
  settlementAsset?: string;
  /** Route-specific per-chunk unit counter; overrides the built-ins below. */
  streamUnitCounter?: (chunk: unknown) => number;
  /** Units requested per top-up. Default: double the original hold. */
  topUpUnits?: number;
  /** How long the stream waits for a top-up. Default: 30s. */
  topUpDeadlineMs?: number;
  /** Headroom (units) that triggers a proactive top-up request. Default: 0. */
  topUpThresholdUnits?: number;
}

/**
 * Builds the per-chunk unit counter for a route.
 *
 * `calls` bills one unit for the stream as a whole (counted on the first
 * chunk), `bytes` counts the forwarded bytes, `tokens` reads explicit usage
 * fields from the chunk and falls back to the byte-length heuristic, and
 * `seconds` bills wall-clock time elapsed since the stream opened.
 */
export function createStreamUnitCounter(
  config: StreamMeterRouteConfig,
): (chunk: unknown) => number {
  if (config.streamUnitCounter) return config.streamUnitCounter;

  const unit = config.unitName.toLowerCase();
  let callCounted = false;
  let billedSecondsCeil = 0;
  const openedAt = Date.now();

  return (chunk: unknown): number => {
    switch (unit) {
      case 'tokens':
        return countTokensInChunk(chunk);
      case 'bytes':
        return chunkByteLength(chunk);
      case 'seconds': {
        const elapsedCeil = Math.max(1, Math.ceil((Date.now() - openedAt) / 1000));
        const delta = elapsedCeil - billedSecondsCeil;
        billedSecondsCeil = elapsedCeil;
        return Math.max(0, delta);
      }
      case 'calls':
      default: {
        if (callCounted) return 0;
        callCounted = true;
        return 1;
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Meter
// ---------------------------------------------------------------------------

export interface StreamReservationMeterOptions extends StreamMeterRouteConfig {
  reservationId: string;
  settlementAsset?: string;
  now?: () => number;
  idFactory?: () => string;
}

export type StreamChunkPlanAction =
  | 'forward'
  | 'forward_then_top_up'
  | 'hold_for_top_up'
  | 'terminate';

export interface StreamChunkPlan {
  action: StreamChunkPlanAction;
  deliveredUnits: number;
  remainingUnits: number;
  /** Present on the two top-up actions; the frame to emit to the client. */
  topUp?: StreamTopUpRequiredFrame;
}

export interface StreamSettlement {
  units: number;
  amount: number;
  /** Always false: a streamed settlement is measured, never a bound fallback. */
  fallbackUsed: false;
}

function roundToCents(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Tracks delivered units against a finite reservation and decides, chunk by
 * chunk, whether to forward, request more state, or terminate.
 *
 * `planChunk` never mutates state — it answers for a candidate chunk — so a
 * chunk held during a top-up negotiation is re-planned, not double-counted.
 * `commitChunk` is the only method that advances delivered units, and it is
 * called exactly when a chunk is written to the client.
 */
export class StreamReservationMeter {
  private readonly reservationId: string;
  private readonly unitName: string;
  private readonly unitPrice: number;
  private readonly settlementAsset: string;
  private readonly topUpUnits: number;
  private readonly topUpDeadlineMs: number;
  private readonly topUpThresholdUnits: number;
  private readonly minimumBillableUnits: number;
  private readonly now: () => number;
  private readonly newId: () => string;

  private reservedUnits: number;
  private deliveredUnits = 0;
  private terminated = false;
  private topUpCounter = 0;

  constructor(options: StreamReservationMeterOptions) {
    this.reservationId = options.reservationId;
    this.unitName = options.unitName;
    this.unitPrice = options.unitPrice;
    this.settlementAsset = options.settlementAsset ?? '';
    this.reservedUnits = options.reservationBound;
    this.topUpUnits = options.topUpUnits ?? Math.max(1, options.reservationBound);
    this.topUpDeadlineMs = options.topUpDeadlineMs ?? DEFAULT_TOP_UP_DEADLINE_MS;
    this.topUpThresholdUnits = options.topUpThresholdUnits ?? 0;
    this.minimumBillableUnits = options.unitName.toLowerCase() === 'calls' ? 1 : 0;
    this.now = options.now ?? (() => Date.now());
    this.newId = options.idFactory ?? (() => `topup_${Math.random().toString(36).slice(2)}`);
  }

  get currentReservedUnits(): number {
    return this.reservedUnits;
  }

  get currentDeliveredUnits(): number {
    return this.deliveredUnits;
  }

  get isTerminated(): boolean {
    return this.terminated;
  }

  /** Decide what to do with a candidate chunk. Does not mutate state. */
  planChunk(chunkUnits: number): StreamChunkPlan {
    const remaining = this.reservedUnits - this.deliveredUnits;
    if (this.terminated) {
      return { action: 'terminate', deliveredUnits: this.deliveredUnits, remainingUnits: remaining };
    }
    if (chunkUnits <= remaining) {
      const remainingAfter = remaining - chunkUnits;
      if (remainingAfter <= this.topUpThresholdUnits) {
        // The chunk is covered, but the hold is about to run dry: forward it
        // and ask for more state before the next one arrives.
        return {
          action: 'forward_then_top_up',
          deliveredUnits: this.deliveredUnits,
          remainingUnits: remaining,
          topUp: this.buildTopUpFrame(this.deliveredUnits + chunkUnits, this.topUpUnits),
        };
      }
      return { action: 'forward', deliveredUnits: this.deliveredUnits, remainingUnits: remaining };
    }
    // The chunk would overrun the hold: hold it (do not forward) and ask for
    // enough units to cover both the overrun and a sensible margin.
    const needed = Math.max(this.topUpUnits, chunkUnits - remaining);
    return {
      action: 'hold_for_top_up',
      deliveredUnits: this.deliveredUnits,
      remainingUnits: remaining,
      topUp: this.buildTopUpFrame(this.deliveredUnits, needed),
    };
  }

  /** Record a chunk that was actually written to the client. */
  commitChunk(chunkUnits: number): void {
    if (this.terminated) return;
    if (!Number.isFinite(chunkUnits) || chunkUnits < 0) {
      throw new RangeError(`chunkUnits must be a finite non-negative number, got ${chunkUnits}`);
    }
    this.deliveredUnits += chunkUnits;
    if (this.deliveredUnits > this.reservedUnits) {
      // A caller that forwards without honouring planChunk would be serving
      // value the reservation does not cover; fail loudly rather than bill it.
      throw new RangeError(
        `delivered units ${this.deliveredUnits} exceed reserved ${this.reservedUnits}`,
      );
    }
  }

  /** Apply an accepted top-up: grow the hold and refresh nothing else. */
  applyTopUp(additionalUnits: number): { reservedUnits: number; remainingUnits: number } {
    if (this.terminated) {
      throw new Error('cannot extend a terminated stream reservation');
    }
    if (!Number.isFinite(additionalUnits) || additionalUnits <= 0) {
      throw new RangeError(`additionalUnits must be positive, received ${additionalUnits}`);
    }
    this.reservedUnits += additionalUnits;
    return {
      reservedUnits: this.reservedUnits,
      remainingUnits: this.reservedUnits - this.deliveredUnits,
    };
  }

  /** Mark the stream terminated; further plans answer `terminate`. */
  terminate(): void {
    this.terminated = true;
  }

  /** Exact settlement for what was delivered — never the reservation bound. */
  settlement(): StreamSettlement {
    const units = Math.max(this.minimumBillableUnits, this.deliveredUnits);
    return { units, amount: roundToCents(units * this.unitPrice), fallbackUsed: false };
  }

  private buildTopUpFrame(
    deliveredAfterForward: number,
    additionalUnits: number,
  ): StreamTopUpRequiredFrame {
    this.topUpCounter += 1;
    return {
      type: 'topup_required',
      topUpId: `${this.reservationId}:topup:${this.topUpCounter}`,
      reservationId: this.reservationId,
      unitName: this.unitName,
      deliveredUnits: deliveredAfterForward,
      reservedUnits: this.reservedUnits,
      additionalUnits,
      additionalAmount: roundToCents(additionalUnits * this.unitPrice),
      settlementAsset: this.settlementAsset,
      deadlineEpochMs: this.now() + this.topUpDeadlineMs,
      topUpPath: streamTopUpPath(this.reservationId),
    };
  }
}

// ---------------------------------------------------------------------------
// Top-up broker
// ---------------------------------------------------------------------------

export interface StreamTopUpRequest {
  topUpId: string;
  reservationId: string;
  agentId: string;
  unitName: string;
  additionalUnits: number;
  additionalAmount: number;
  settlementAsset: string;
  deadlineMs: number;
  requestedAtEpochMs: number;
}

export interface StreamTopUpGrant {
  reservationId: string;
  topUpId: string;
  additionalUnits: number;
  additionalAmount: number;
}

interface PendingTopUp {
  request: StreamTopUpRequest;
  resolve: (grant: StreamTopUpGrant | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Joins the streaming request path to the top-up HTTP endpoint.
 *
 * The stream publishes a pending request (one per reservation at a time) and
 * awaits a grant; the top-up endpoint verifies fresh channel state, extends
 * the reservation, and submits the grant. A decline, a superseding request,
 * or the deadline resolves `null`, which the stream reads as "terminate
 * gracefully and charge exactly what was delivered".
 */
export class StreamTopUpBroker {
  private readonly pendingByReservation = new Map<string, PendingTopUp>();

  publish(request: StreamTopUpRequest): Promise<StreamTopUpGrant | null> {
    // One outstanding request per reservation: a superseded wait never hangs.
    this.decline(request.reservationId, 'superseded');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingByReservation.delete(request.reservationId);
        resolve(null);
      }, request.deadlineMs);
      timer.unref?.();
      this.pendingByReservation.set(request.reservationId, { request, resolve, timer });
    });
  }

  /** Resolve the waiting stream with an accepted grant. */
  submit(reservationId: string, grant: Omit<StreamTopUpGrant, 'reservationId'>): boolean {
    const entry = this.pendingByReservation.get(reservationId);
    if (!entry) return false;
    this.pendingByReservation.delete(reservationId);
    clearTimeout(entry.timer);
    entry.resolve({ ...grant, reservationId });
    return true;
  }

  /** Resolve the waiting stream with "no top-up is coming". */
  decline(reservationId: string, _reason: string): void {
    const entry = this.pendingByReservation.get(reservationId);
    if (!entry) return;
    this.pendingByReservation.delete(reservationId);
    clearTimeout(entry.timer);
    entry.resolve(null);
  }

  pendingFor(reservationId: string): StreamTopUpRequest | null {
    return this.pendingByReservation.get(reservationId)?.request ?? null;
  }

  listPending(): StreamTopUpRequest[] {
    return Array.from(this.pendingByReservation.values()).map((entry) => entry.request);
  }

  clear(): void {
    for (const entry of Array.from(this.pendingByReservation.values())) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    this.pendingByReservation.clear();
  }
}

export const streamTopUpBroker = new StreamTopUpBroker();
