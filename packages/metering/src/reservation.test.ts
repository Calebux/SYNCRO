import { describe, expect, it } from 'vitest';
import { ReservationLedger, type AllowanceStore } from './reservation';

function store(limit = 100): AllowanceStore & { used: number } {
  return {
    used: 0,
    limitFor: () => limit,
    usedBy(this: { used: number }) { return this.used; },
    recordUsage(this: { used: number }, _p, amount) { this.used += amount; },
  } as AllowanceStore & { used: number };
}

describe('ReservationLedger', () => {
  it('holds at admission so concurrent calls cannot both be admitted', () => {
    const l = new ReservationLedger(store(100));
    l.reserve('a', '/r', 60);
    expect(l.availableFor('a')).toBe(40);
    expect(() => l.reserve('a', '/r', 60)).toThrow(/Insufficient allowance/);
  });

  it('charges the actual and releases the difference', () => {
    const s = store();
    const l = new ReservationLedger(s);
    const r = l.reserve('a', '/r', 50);
    expect(l.commit(r.id, 10)).toEqual({ charged: 10, released: 40 });
    expect(s.used).toBe(10);
    expect(l.availableFor('a')).toBe(90);
  });

  it('records no usage when a failed call is released', () => {
    const s = store();
    const l = new ReservationLedger(s);
    l.release(l.reserve('a', '/r', 50).id);
    expect(s.used).toBe(0);
    expect(l.availableFor('a')).toBe(100);
  });

  it('never charges an abandoned reservation', () => {
    let now = 0;
    const s = store();
    const l = new ReservationLedger(s, 1_000, () => now);
    const r = l.reserve('a', '/r', 50);

    now = 1_001;
    expect(l.sweep()).toHaveLength(1);
    expect(s.used).toBe(0);
    expect(l.availableFor('a')).toBe(100);
    // A late commit fails loudly rather than mis-billing.
    expect(() => l.commit(r.id, 50)).toThrow(/is expired/);
  });

  it('extends a held hold mid-stream and settles usage above the original bound', () => {
    const s = store(100);
    const l = new ReservationLedger(s);
    const r = l.reserve('a', '/r', 50);
    expect(l.extend(r.id, 30)).toEqual({ reservedUnits: 80, added: 30 });
    // Usage past the original bound is now billable against the extended hold.
    expect(l.commit(r.id, 75)).toEqual({ charged: 75, released: 5 });
    expect(s.used).toBe(75);
  });

  it('refuses a top-up that would over-commit the allowance', () => {
    const l = new ReservationLedger(store(100));
    const r = l.reserve('a', '/r', 60);
    // Only 40 units of headroom remain; extending by 50 must be refused.
    expect(() => l.extend(r.id, 50)).toThrow(/Insufficient allowance to extend/);
    // The refused top-up leaves the original hold untouched.
    expect(() => l.commit(r.id, 61)).toThrow(RangeError);
  });

  it('refreshes expiry on extend so a long stream is not swept mid-response', () => {
    let now = 0;
    const s = store();
    const l = new ReservationLedger(s, 1_000, () => now);
    const r = l.reserve('a', '/r', 50);

    now = 900;
    l.extend(r.id, 10);
    now = 1_500;
    // Past the original TTL, but inside the refreshed one — commit still works.
    expect(l.commit(r.id, 40)).toEqual({ charged: 40, released: 20 });
  });

  it('rejects a commit above the hold', () => {
    const l = new ReservationLedger(store());
    const r = l.reserve('a', '/r', 10);
    expect(() => l.commit(r.id, 11)).toThrow(RangeError);
  });

  it('rejects a second settlement', () => {
    const l = new ReservationLedger(store());
    const r = l.reserve('a', '/r', 10);
    l.commit(r.id, 5);
    expect(() => l.commit(r.id, 5)).toThrow(/not held/);
    expect(() => l.release(r.id)).toThrow(/not held/);
  });
});
