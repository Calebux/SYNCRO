/**
 * Tests for RedisRateLimiter (Issue #1963).
 *
 * Covers:
 *  - Shared-bucket semantics: two logical instances using the same FakeRedisClient
 *    share one bucket per agent × route.
 *  - Redis-down fail-open behaviour with the small local fallback bucket.
 *  - Per-instance fallback burst is bounded by `localFallbackBurst`.
 *  - Policy management surface (setPolicy / clearPolicy / policyFor).
 *  - onFallback fires once per outage episode, not on every call.
 *  - Recovery: Redis-down → Redis-up resets the fallback flag.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RedisRateLimiter, RATE_LIMIT_LUA, type RateLimitRedisClient } from './redis-rate-limit';
import { DEFAULT_RATE_LIMIT_POLICY, type RateLimitPolicy } from './rate-limit';

// ── Fake Redis client for testing ──────────────────────────────────────────

/**
 * Minimal in-memory Redis that executes RATE_LIMIT_LUA via a JS mirror and
 * stores hash fields in a plain Map. All operations are synchronous under the
 * hood — the Promise wrapper satisfies the interface.
 */
class FakeRateLimitRedis implements RateLimitRedisClient {
  private readonly hashes = new Map<string, Map<string, string>>();
  private nowMs: () => number = () => Date.now();

  setClock(fn: () => number): void {
    this.nowMs = fn;
  }

  async ping(): Promise<string> {
    return 'PONG';
  }

  async eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown> {
    if (script !== RATE_LIMIT_LUA) throw new Error('unknown script');
    return this.runRateLimit(options.keys, options.arguments);
  }

  private hash(key: string): Map<string, string> {
    let h = this.hashes.get(key);
    if (!h) {
      h = new Map();
      this.hashes.set(key, h);
    }
    return h;
  }

  private runRateLimit(keys: string[], args: string[]): unknown {
    const key = keys[0]!;
    const capacity    = Number(args[0]);
    const rate        = Number(args[1]);
    const intervalMs  = Number(args[2]);
    const requested   = Number(args[3]);
    const now         = Number(args[4]);
    // args[5] is TTL — ignored in fake (no expiry needed for tests)

    const h = this.hash(key);
    const tokensRaw  = h.get('tokens');
    const updatedRaw = h.get('updatedAt');

    let tokens: number;
    const updated = Number(updatedRaw ?? 0);

    if (tokensRaw === undefined) {
      tokens = capacity;
    } else {
      tokens = Number(tokensRaw);
      const elapsed = updated <= now ? now - updated : 0;
      tokens = Math.min(capacity, tokens + elapsed * rate);
    }

    if (tokens >= requested) {
      const next = tokens - requested;
      h.set('tokens', String(next));
      h.set('updatedAt', String(now));
      return [1, next, 0];
    }

    const retry =
      rate > 0 ? Math.ceil((requested - tokens) / rate) : intervalMs;
    return [0, tokens, retry];
  }

  /** Test helper: wipe all state. */
  flushAll(): void {
    this.hashes.clear();
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

function tightPolicy(overrides: Partial<RateLimitPolicy> = {}): RateLimitPolicy {
  return {
    requestsPerInterval: 2,
    intervalMs: 1_000,
    burstAllowance: 0,
    ...overrides,
  };
}

function makeClock(startMs = 1_700_000_000_000): {
  clock: () => number;
  advance: (ms: number) => void;
} {
  let now = startMs;
  return {
    clock: () => now,
    advance: (ms: number) => { now += ms; },
  };
}

// ── Shared-bucket tests ────────────────────────────────────────────────────

describe('RedisRateLimiter — shared bucket across instances (Issue #1963)', () => {
  let redis: FakeRateLimitRedis;
  let instanceA: RedisRateLimiter;
  let instanceB: RedisRateLimiter;
  let clock: () => number;
  let advance: (ms: number) => void;

  beforeEach(() => {
    redis = new FakeRateLimitRedis();
    const c = makeClock();
    clock = c.clock;
    advance = c.advance;
    redis.setClock(clock);

    // Two limiter instances pointing at the same FakeRateLimitRedis.
    instanceA = new RedisRateLimiter({ redis, now: clock });
    instanceB = new RedisRateLimiter({ redis, now: clock });

    const policy = tightPolicy({ requestsPerInterval: 2, burstAllowance: 0 });
    instanceA.setPolicy('POST:/echo/*', policy);
    instanceB.setPolicy('POST:/echo/*', policy);
  });

  it('two instances share one bucket — combined burst is 2, not 4', async () => {
    // Capacity is 2. Instance A uses 1, instance B uses 1 → bucket empty.
    const r1 = await instanceA.consume('agent-x', 'POST:/echo/*');
    const r2 = await instanceB.consume('agent-x', 'POST:/echo/*');
    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);

    // Both instances should now be denied.
    const d1 = await instanceA.consume('agent-x', 'POST:/echo/*');
    const d2 = await instanceB.consume('agent-x', 'POST:/echo/*');
    expect(d1.allowed).toBe(false);
    expect(d2.allowed).toBe(false);
  });

  it('bucket refills after the interval and is visible to both instances', async () => {
    await instanceA.consume('agent-x', 'POST:/echo/*');
    await instanceA.consume('agent-x', 'POST:/echo/*');

    // Still denied on both sides.
    expect((await instanceA.consume('agent-x', 'POST:/echo/*')).allowed).toBe(false);
    expect((await instanceB.consume('agent-x', 'POST:/echo/*')).allowed).toBe(false);

    // Advance past a full interval → 2 tokens refilled.
    advance(1_000);

    expect((await instanceB.consume('agent-x', 'POST:/echo/*')).allowed).toBe(true);
  });

  it('different agents have isolated buckets', async () => {
    // Exhaust agent-x.
    await instanceA.consume('agent-x', 'POST:/echo/*');
    await instanceA.consume('agent-x', 'POST:/echo/*');

    // agent-y is a fresh bucket.
    const r = await instanceB.consume('agent-y', 'POST:/echo/*');
    expect(r.allowed).toBe(true);
  });

  it('different routes have isolated buckets', async () => {
    instanceA.setPolicy('POST:/other/*', tightPolicy({ requestsPerInterval: 1, burstAllowance: 0 }));
    instanceB.setPolicy('POST:/other/*', tightPolicy({ requestsPerInterval: 1, burstAllowance: 0 }));

    await instanceA.consume('agent-x', 'POST:/echo/*');
    await instanceA.consume('agent-x', 'POST:/echo/*');

    // Other route still has tokens.
    expect((await instanceB.consume('agent-x', 'POST:/other/*')).allowed).toBe(true);
  });

  it('reports retryAfterMs > 0 when denied', async () => {
    await instanceA.consume('agent-x', 'POST:/echo/*');
    await instanceA.consume('agent-x', 'POST:/echo/*');
    const denied = await instanceA.consume('agent-x', 'POST:/echo/*');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
  });

  it('no policy → unconditionally allowed with Infinity limit', async () => {
    const r = await instanceA.consume('agent-z', 'POST:/unlisted/*');
    expect(r).toMatchObject({ allowed: true, remaining: Infinity, limit: Infinity });
  });
});

// ── Redis-down fail-open tests ─────────────────────────────────────────────

describe('RedisRateLimiter — Redis-down fail-open behaviour (Issue #1963)', () => {
  function brokenRedis(): RateLimitRedisClient {
    return {
      async eval() { throw new Error('ECONNREFUSED'); },
      async ping() { throw new Error('ECONNREFUSED'); },
    };
  }

  it('fails open with the local fallback bucket when Redis is unreachable', async () => {
    const limiter = new RedisRateLimiter({
      redis: brokenRedis(),
      localFallbackBurst: 3,
    });
    limiter.setPolicy('POST:/echo/*', tightPolicy({ requestsPerInterval: 10, burstAllowance: 0 }));

    // Up to localFallbackBurst requests pass.
    for (let i = 0; i < 3; i++) {
      const r = await limiter.consume('agent-a', 'POST:/echo/*');
      expect(r.allowed).toBe(true);
    }

    // The 4th is denied by the local fallback.
    const denied = await limiter.consume('agent-a', 'POST:/echo/*');
    expect(denied.allowed).toBe(false);
  });

  it('calls onFallback exactly once per outage episode, not per consume call', async () => {
    const spy = vi.fn();
    const limiter = new RedisRateLimiter({
      redis: brokenRedis(),
      localFallbackBurst: 10,
      onFallback: spy,
    });
    limiter.setPolicy('POST:/echo/*', tightPolicy({ requestsPerInterval: 100, burstAllowance: 0 }));

    await limiter.consume('agent-a', 'POST:/echo/*');
    await limiter.consume('agent-a', 'POST:/echo/*');
    await limiter.consume('agent-a', 'POST:/echo/*');

    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('fallback bucket is per-agent — different agents have separate fallback tokens', async () => {
    const limiter = new RedisRateLimiter({
      redis: brokenRedis(),
      localFallbackBurst: 1,
    });
    limiter.setPolicy('POST:/echo/*', tightPolicy({ requestsPerInterval: 10, burstAllowance: 0 }));

    // agent-a exhausts its fallback.
    await limiter.consume('agent-a', 'POST:/echo/*');
    expect((await limiter.consume('agent-a', 'POST:/echo/*')).allowed).toBe(false);

    // agent-b still has its own fallback token.
    expect((await limiter.consume('agent-b', 'POST:/echo/*')).allowed).toBe(true);
  });

  it('fallback capacity is bounded by localFallbackBurst even if full policy capacity is larger', async () => {
    const limiter = new RedisRateLimiter({
      redis: brokenRedis(),
      localFallbackBurst: 2,
    });
    // Policy allows 100 burst.
    limiter.setPolicy('POST:/echo/*', tightPolicy({
      requestsPerInterval: 60,
      intervalMs: 60_000,
      burstAllowance: 40,
    }));

    let admitted = 0;
    for (let i = 0; i < 10; i++) {
      if ((await limiter.consume('agent-a', 'POST:/echo/*')).allowed) admitted++;
    }
    expect(admitted).toBe(2); // capped at localFallbackBurst
  });

  it('recovery: Redis-up after Redis-down resets the fallback flag', async () => {
    const spy = vi.fn();
    let failing = true;
    const redis: RateLimitRedisClient = {
      async eval(script, opts) {
        if (failing) throw new Error('down');
        // Delegate to real fake for the success case.
        const fake = new FakeRateLimitRedis();
        return fake.eval(script, opts);
      },
      async ping() { return 'PONG'; },
    };

    const limiter = new RedisRateLimiter({
      redis,
      localFallbackBurst: 10,
      onFallback: spy,
    });
    limiter.setPolicy('POST:/echo/*', tightPolicy({ requestsPerInterval: 10, burstAllowance: 0 }));

    // First call: Redis down → triggers fallback.
    await limiter.consume('agent-a', 'POST:/echo/*');
    expect(spy).toHaveBeenCalledTimes(1);

    // Redis recovers — per-instance fake state has no prior bucket so the
    // script starts fresh (capacity = 2).
    failing = false;
    await limiter.consume('agent-a', 'POST:/echo/*');
    expect(spy).toHaveBeenCalledTimes(1); // still 1; not re-triggered

    // Redis goes down again → onFallback fires a second time.
    failing = true;
    await limiter.consume('agent-a', 'POST:/echo/*');
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

// ── Policy management ──────────────────────────────────────────────────────

describe('RedisRateLimiter — policy management', () => {
  it('setPolicy / policyFor round-trips correctly', () => {
    const limiter = new RedisRateLimiter({
      redis: { eval: async () => [], ping: async () => 'PONG' },
    });
    limiter.setPolicy('POST:/x/*', { requestsPerInterval: 5, intervalMs: 1_000, burstAllowance: 2 });
    expect(limiter.policyFor('POST:/x/*')).toMatchObject({
      requestsPerInterval: 5,
      intervalMs: 1_000,
      burstAllowance: 2,
    });
  });

  it('clearPolicy removes the policy so consume is unconditional', async () => {
    const limiter = new RedisRateLimiter({
      redis: { eval: async () => [], ping: async () => 'PONG' },
    });
    limiter.setPolicy('POST:/x/*', { requestsPerInterval: 0, intervalMs: 1_000, burstAllowance: 0 });
    limiter.clearPolicy('POST:/x/*');
    expect(limiter.policyFor('POST:/x/*')).toBeUndefined();
    const r = await limiter.consume('agent-a', 'POST:/x/*');
    expect(r).toMatchObject({ allowed: true, remaining: Infinity });
  });

  it('setPolicy fills missing fields with DEFAULT_RATE_LIMIT_POLICY', () => {
    const limiter = new RedisRateLimiter({
      redis: { eval: async () => [], ping: async () => 'PONG' },
    });
    limiter.setPolicy('POST:/x/*', {});
    expect(limiter.policyFor('POST:/x/*')).toEqual(DEFAULT_RATE_LIMIT_POLICY);
  });

  it('setPolicy rejects invalid fields', () => {
    const limiter = new RedisRateLimiter({
      redis: { eval: async () => [], ping: async () => 'PONG' },
    });
    expect(() =>
      limiter.setPolicy('POST:/x/*', { requestsPerInterval: -1 }),
    ).toThrow(/requestsPerInterval/);
  });

  it('setPolicy wipes stale fallback buckets so a policy change applies immediately during outage', async () => {
    const limiter = new RedisRateLimiter({
      redis: { eval: async () => { throw new Error('down'); }, ping: async () => 'PONG' },
      localFallbackBurst: 1,
    });
    limiter.setPolicy('POST:/x/*', { requestsPerInterval: 1, intervalMs: 1_000, burstAllowance: 0 });

    // Exhaust the fallback bucket.
    await limiter.consume('agent-a', 'POST:/x/*');
    expect((await limiter.consume('agent-a', 'POST:/x/*')).allowed).toBe(false);

    // Replace the policy → bucket wiped.
    limiter.setPolicy('POST:/x/*', { requestsPerInterval: 10, intervalMs: 1_000, burstAllowance: 0 });
    expect((await limiter.consume('agent-a', 'POST:/x/*')).allowed).toBe(true);
  });
});
