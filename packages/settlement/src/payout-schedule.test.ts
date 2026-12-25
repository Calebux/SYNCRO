import { describe, expect, it } from 'vitest';
import { accumulatePayout, decidePayout, type PayoutAccumulator, type PayoutPolicy } from './payout-schedule';

describe('provider payout schedules', () => {
  const thresholdPolicy: PayoutPolicy = {
    schedule: 'threshold',
    minimumAmount: 100n,
    maxHoldMs: 7 * 24 * 60 * 60 * 1000,
  };

  it('rolls below-threshold earnings over until the threshold is crossed', () => {
    const now = 1_700_000_000_000;
    let balance: PayoutAccumulator = { accumulatedAmount: 0n, firstEarningAtMs: null };

    balance = accumulatePayout(balance, 40n, now);
    expect(decidePayout(thresholdPolicy, balance, now + 1_000).shouldPayout).toBe(false);

    balance = accumulatePayout(balance, 59n, now + 1_000);
    expect(decidePayout(thresholdPolicy, balance, now + 2_000).shouldPayout).toBe(false);

    balance = accumulatePayout(balance, 1n, now + 2_000);
    const decision = decidePayout(thresholdPolicy, balance, now + 2_000);
    expect(decision.shouldPayout).toBe(true);
    expect(decision.remainingAmount).toBe(0n);
  });

  it('applies a daily schedule with a maximum hold period', () => {
    const policy: PayoutPolicy = {
      schedule: 'daily',
      minimumAmount: 100n,
      maxHoldMs: 2 * 24 * 60 * 60 * 1000,
    };
    const now = 1_700_000_000_000;
    const balance = accumulatePayout({ accumulatedAmount: 0n, firstEarningAtMs: null }, 10n, now);

    expect(decidePayout(policy, balance, now + 23 * 60 * 60 * 1000).shouldPayout).toBe(false);
    expect(decidePayout(policy, balance, now + 24 * 60 * 60 * 1000).shouldPayout).toBe(true);
  });

  it('forces payout at the maximum hold period for weekly schedules', () => {
    const policy: PayoutPolicy = {
      schedule: 'weekly',
      minimumAmount: 10_000n,
      maxHoldMs: 3 * 24 * 60 * 60 * 1000,
    };
    const now = 1_700_000_000_000;
    const balance = accumulatePayout({ accumulatedAmount: 0n, firstEarningAtMs: null }, 50n, now);

    expect(decidePayout(policy, balance, now + 3 * 24 * 60 * 60 * 1000).shouldPayout).toBe(true);
  });
});
