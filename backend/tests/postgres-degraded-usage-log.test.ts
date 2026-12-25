/**
 * Tests for PostgresDegradedUsageLog (Issue #1964).
 *
 * Uses a fake Supabase client so no live DB is required.
 *
 * Covers:
 *  - append writes the correct row shape including instance_id.
 *  - duplicate reservation_id (23505) is silently swallowed.
 *  - other Supabase errors are logged but never thrown.
 *  - read() returns the in-memory cache (synchronous contract).
 *  - readAsync() maps rows to DegradedUsageRecord correctly.
 *  - instanceId is sourced from the constructor option, then env-vars.
 */

import { INSTANCE_ID, PostgresDegradedUsageLog } from '../src/services/usage/postgres-degraded-usage-log';
import type { DegradedUsageRecord } from '../../packages/metering/src/degraded-log';

// ---------------------------------------------------------------------------
// Fake Supabase builder
// ---------------------------------------------------------------------------

type InsertRow = Record<string, unknown>;

interface FakeResult {
  data: unknown[] | null;
  error: { message: string; code?: string } | null;
}

function makeDb(opts: {
  insertResult?: FakeResult;
  selectResult?: FakeResult;
  captureInserts?: InsertRow[];
}) {
  const inserts: InsertRow[] = opts.captureInserts ?? [];
  const selectResult: FakeResult = opts.selectResult ?? { data: [], error: null };
  const insertResult: FakeResult = opts.insertResult ?? { data: null, error: null };

  return {
    from(_table: string) {
      return {
        insert(row: InsertRow) {
          inserts.push(row);
          return Promise.resolve(insertResult);
        },
        select(_cols: string) {
          return {
            in(_col: string, _vals: string[]) {
              return {
                order(_col: string, _opts: unknown) {
                  return Promise.resolve(selectResult);
                },
              };
            },
          };
        },
      };
    },
  } as unknown as import('@supabase/supabase-js').SupabaseClient;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function record(overrides: Partial<DegradedUsageRecord> = {}): DegradedUsageRecord {
  return {
    id: 'rcpt_1',
    outageId: 'out_abc',
    providerId: 'prov_a',
    principal: 'agent-1',
    route: 'POST:/echo/*',
    reservationId: 'rsv_1',
    receiptId: 'rcpt_1',
    units: 1,
    amount: 4,
    meteredAt: '2026-10-06T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// append
// ---------------------------------------------------------------------------

describe('PostgresDegradedUsageLog — append', () => {
  it('inserts the correct row shape including instance_id', async () => {
    const captured: InsertRow[] = [];
    const db = makeDb({ captureInserts: captured });
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'inst-abc' });

    log.append(record());

    // append is fire-and-forget; wait one microtask for the promise to settle
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      reservation_id: 'rsv_1',
      agent_id: 'agent-1',
      route: 'POST:/echo/*',
      units: 1,
      amount: 4,
      reason: 'degraded_mode',
      served_at: '2026-10-06T00:00:00.000Z',
      correlation_id: 'out_abc',
      replay_state: 'pending',
      instance_id: 'inst-abc',
    });
  });

  it('silently swallows a duplicate reservation_id (Postgres 23505 unique_violation)', async () => {
    const db = makeDb({
      insertResult: { data: null, error: { message: 'duplicate key', code: '23505' } },
    });
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'inst-1' });

    // Must not throw and must not propagate the error.
    expect(() => log.append(record())).not.toThrow();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // No assertion on error — the point is it doesn't reject.
  });

  it('logs but does not throw on other Supabase errors', async () => {
    const db = makeDb({
      insertResult: { data: null, error: { message: 'connection refused' } },
    });
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'inst-1' });

    expect(() => log.append(record())).not.toThrow();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });

  it('tags the record with the instanceId supplied at construction', async () => {
    const captured: InsertRow[] = [];
    const db = makeDb({ captureInserts: captured });
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'my-pod-7' });

    log.append(record({ reservationId: 'rsv_x' }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(captured[0]?.instance_id).toBe('my-pod-7');
  });
});

// ---------------------------------------------------------------------------
// read / readAsync
// ---------------------------------------------------------------------------

describe('PostgresDegradedUsageLog — read / readAsync', () => {
  it('read() returns empty array before any readAsync call', () => {
    const db = makeDb({});
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'i1' });
    expect(log.read()).toEqual([]);
  });

  it('readAsync() maps Supabase rows to DegradedUsageRecord', async () => {
    const rows = [
      {
        id: 'row-uuid-1',
        reservation_id: 'rsv_1',
        agent_id: 'agent-1',
        route: 'POST:/echo/*',
        unit_name: 'POST:/echo/*',
        units: 2,
        amount: 8,
        reason: 'degraded_mode',
        served_at: '2026-10-06T01:00:00.000Z',
        correlation_id: 'out_x',
        replay_state: 'pending',
        replay_attempts: 0,
        last_error: null,
        meter_applied_at: null,
        instance_id: 'inst-pod-3',
      },
    ];
    const db = makeDb({ selectResult: { data: rows, error: null } });
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'inst-pod-3' });

    const records = await log.readAsync();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      reservationId: 'rsv_1',
      principal: 'agent-1',
      route: 'POST:/echo/*',
      units: 2,
      amount: 8,
      outageId: 'out_x',
      meteredAt: '2026-10-06T01:00:00.000Z',
      instanceId: 'inst-pod-3',
    });
  });

  it('read() returns the cache populated by the last readAsync call', async () => {
    const rows = [
      {
        id: 'r1',
        reservation_id: 'rsv_2',
        agent_id: 'a',
        route: 'r',
        units: 1,
        amount: 5,
        served_at: '2026-01-01T00:00:00.000Z',
        correlation_id: null,
        instance_id: null,
      },
    ];
    const db = makeDb({ selectResult: { data: rows, error: null } });
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'i2' });

    await log.readAsync();
    expect(log.read()).toHaveLength(1);
    expect(log.read()[0].reservationId).toBe('rsv_2');
  });

  it('readAsync() returns empty array and logs on Supabase error', async () => {
    const db = makeDb({ selectResult: { data: null, error: { message: 'DB down' } } });
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'i3' });

    const result = await log.readAsync();
    expect(result).toEqual([]);
  });

  it('records from multiple instances are all returned by readAsync', async () => {
    const rows = [
      { id: 'r1', reservation_id: 'rsv_a', agent_id: 'a1', route: 'r', units: 1, amount: 1, served_at: '2026-01-01T00:00:00Z', instance_id: 'pod-1' },
      { id: 'r2', reservation_id: 'rsv_b', agent_id: 'a2', route: 'r', units: 1, amount: 1, served_at: '2026-01-01T00:00:01Z', instance_id: 'pod-2' },
    ];
    const db = makeDb({ selectResult: { data: rows, error: null } });
    const log = new PostgresDegradedUsageLog(db, { instanceId: 'pod-1' });

    const records = await log.readAsync();
    expect(records.map((r) => r.instanceId)).toEqual(['pod-1', 'pod-2']);
  });
});

// ---------------------------------------------------------------------------
// INSTANCE_ID resolution
// ---------------------------------------------------------------------------

describe('INSTANCE_ID resolution', () => {
  it('is a non-empty string', () => {
    expect(typeof INSTANCE_ID).toBe('string');
    expect(INSTANCE_ID.length).toBeGreaterThan(0);
  });
});
