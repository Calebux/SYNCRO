
import { describe, expect, it } from 'vitest';
import { PrincipalAggregateCap } from '../src/v3/principal-cap';

describe('PrincipalAggregateCap', () => {
  it('counts 10,000 payments of $0.004 as $40', () => {
    const cap = new PrincipalAggregateCap();
    cap.setDailyLimit('principal-1', 50);

    for (let i = 0; i < 10_000; i++) {
      cap.recordSpend('principal-1', 0.004);
    }

    expect(cap.spentUsdc('principal-1')).toBe(40);
    expect(cap.remainingUsdc('principal-1')).toBe(10);
  });

  it('rejects reservations that exceed the daily limit', () => {
    const cap = new PrincipalAggregateCap();
    cap.setDailyLimit('principal-1', 40);

    for (let i = 0; i < 10_000; i++) {
      cap.recordSpend('principal-1', 0.004);
    }

    expect(() => cap.reserve('principal-1', 0.004)).toThrow();
  });

  it('never exceeds the limit with 100 parallel reservation attempts', async () => {
    const cap = new PrincipalAggregateCap();
    cap.setDailyLimit('principal-1', 1);

    const results = await Promise.all(
      Array.from({ length: 100 }, async () => {
        try {
          return cap.reserve('principal-1', 0.02);
        } catch {
          return null; // over the cap: reserve throws PrincipalCapError
        }
      }),
    );

    const accepted = results.filter(
      (reservation): reservation is string => reservation !== null,
    );

    expect(accepted).toHaveLength(50);
    expect(cap.remainingUsdc('principal-1')).toBe(0);
  });

  it('preserves limits and spending after state restoration', () => {
    const original = new PrincipalAggregateCap();
    original.setDailyLimit('principal-1', 1);

    const reservation = original.reserve('principal-1', 0.5);
    expect(reservation).not.toBeNull();

    original.commit(reservation!, 0.4);

    const persistedState = original.exportState();

    // Simulate a newly constructed service after restart.
    const restored = new PrincipalAggregateCap();
    restored.restoreState(persistedState);

    expect(restored.limitUsdc('principal-1')).toBe(1);
    expect(restored.spentUsdc('principal-1')).toBe(0.4);
    expect(restored.remainingUsdc('principal-1')).toBe(0.6);
  });
});
