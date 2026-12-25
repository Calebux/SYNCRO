export type PayoutSchedule = 'daily' | 'weekly' | 'threshold';

export interface PayoutPolicy {
  schedule: PayoutSchedule;
  /** Minimum accumulated payout in the smallest asset unit. */
  minimumAmount: bigint;
  /** Maximum time earnings may remain below the threshold or schedule. */
  maxHoldMs: number;
}

export interface PayoutAccumulator {
  accumulatedAmount: bigint;
  firstEarningAtMs: number | null;
}

export interface PayoutDecision {
  shouldPayout: boolean;
  remainingAmount: bigint;
  nextPayoutAtMs: number | null;
}

export function accumulatePayout(
  accumulator: PayoutAccumulator,
  amount: bigint,
  nowMs: number,
): PayoutAccumulator {
  if (amount < 0n) throw new Error('payout amount cannot be negative');
  return {
    accumulatedAmount: accumulator.accumulatedAmount + amount,
    firstEarningAtMs: accumulator.firstEarningAtMs ?? nowMs,
  };
}

export function scheduleIntervalMs(schedule: PayoutSchedule): number | null {
  if (schedule === 'daily') return 24 * 60 * 60 * 1000;
  if (schedule === 'weekly') return 7 * 24 * 60 * 60 * 1000;
  return null;
}

/** Decide whether accumulated earnings should be paid now. */
export function decidePayout(
  policy: PayoutPolicy,
  accumulator: PayoutAccumulator,
  nowMs: number,
): PayoutDecision {
  const intervalMs = scheduleIntervalMs(policy.schedule);
  const heldSinceMs = accumulator.firstEarningAtMs;
  const thresholdReached = accumulator.accumulatedAmount >= policy.minimumAmount;
  const scheduled = intervalMs !== null
    && heldSinceMs !== null
    && nowMs - heldSinceMs >= intervalMs;
  const heldUntilMax = heldSinceMs !== null
    && nowMs - heldSinceMs >= policy.maxHoldMs;

  const shouldPayout = thresholdReached || scheduled || heldUntilMax;
  const nextFromSchedule = intervalMs !== null && heldSinceMs !== null
    ? heldSinceMs + intervalMs
    : null;
  const nextFromHold = heldSinceMs !== null ? heldSinceMs + policy.maxHoldMs : null;
  const candidates = [nextFromSchedule, nextFromHold].filter((value): value is number => value !== null);
  const nextPayoutAtMs = candidates.length > 0 ? Math.min(...candidates) : null;

  return {
    shouldPayout,
    remainingAmount: shouldPayout ? 0n : accumulator.accumulatedAmount,
    nextPayoutAtMs,
  };
}
