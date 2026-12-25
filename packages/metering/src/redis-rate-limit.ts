/**
 * Redis-backed rate limiter for multi-instance deployments (Issue #1963).
 *
 * ## Problem
 * `RateLimiter` stores token-bucket state in process memory. Behind a load
 * balancer each instance has its own buckets, so N instances admit N× the
 * configured burst. Buckets also reset on deploy, wiping any partially-spent
 * burst.
 *
 * ## Solution
 * `RedisRateLimiter` stores bucket state in Redis under a key shared by all
 * instances. Each `consume()` runs an atomic Lua script that:
 *   1. Fetches the current token count and the timestamp of the last update.
 *   2. Refills tokens proportional to elapsed wall time.
 *   3. If enough tokens are available, deducts them and writes the new state.
 *   4. Returns the decision plus a `retryAfterMs` hint.
 *
 * All reads and writes happen inside a single EVAL call, so the operation is
 * serialised on Redis's single-threaded executor — no compare-and-swap loop
 * and no MULTI/EXEC overhead.
 *
 * ## Redis-down behaviour
 * When Redis is unreachable the limiter fails **open** with a small local
 * token bucket (configurable via `localFallbackBurst`, default 5). The
 * per-instance burst is intentionally smaller than the full policy burst so
 * the platform degrades gracefully rather than halting completely. This
 * decision is logged via the `onFallback` callback so the operator knows Redis
 * is out.
 *
 * Rationale: rate limiting is a quality-of-service guard, not a billing fence.
 * Over-admitting a handful of requests during a brief Redis outage is
 * preferable to blocking legitimate traffic while billing continues via the
 * metering path (which has its own degraded-mode handling — Issue #1444).
 *
 * ## Key space
 * `${keyPrefix}:rl:${route}:${agentId}` — one hash per agent × route.
 * `tokens` (float string) and `updatedAt` (ms epoch string) are stored in the
 * hash. The key is given a TTL slightly longer than the policy interval so
 * idle buckets are reclaimed automatically.
 */

import {
  normalizeRateLimitPolicy,
  type RateLimitDecision,
  type RateLimitPolicy,
} from './rate-limit';

/** Minimal Redis surface needed by the rate limiter. */
export interface RateLimitRedisClient {
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>;
  ping(): Promise<string>;
}

export interface RedisRateLimiterOptions {
  redis: RateLimitRedisClient;
  /** Key namespace shared across all gateway instances. Default: `'rl:v1'`. */
  keyPrefix?: string;
  /**
   * Per-instance burst tokens available when Redis is unreachable.
   * Intentionally small — just enough to serve in-flight requests.
   * Default: 5.
   */
  localFallbackBurst?: number;
  /**
   * Called once per Redis error (not once per consume call).  Use it to emit
   * a metric or log line without flooding the output.
   */
  onFallback?: (err: unknown) => void;
  /** Override for testing. */
  now?: () => number;
}

/**
 * Atomic token-bucket script.
 *
 * KEYS[1]  bucket hash key
 * ARGV[1]  capacity           (requestsPerInterval + burstAllowance)
 * ARGV[2]  ratePerMs          (requestsPerInterval / intervalMs)
 * ARGV[3]  intervalMs         (used as retryAfterMs when ratePerMs === 0)
 * ARGV[4]  tokens requested   (always 1 for gateway calls)
 * ARGV[5]  now (ms epoch)
 * ARGV[6]  key TTL (ms)       (kept alive while the bucket is active)
 *
 * Returns a 3-element array:
 *   [1, remaining, 0]           — allowed
 *   [0, remaining, retryAfterMs] — denied
 */
export const RATE_LIMIT_LUA = `
local key = KEYS[1]
local capacity   = tonumber(ARGV[1])
local rate       = tonumber(ARGV[2])
local intervalMs = tonumber(ARGV[3])
local requested  = tonumber(ARGV[4])
local now        = tonumber(ARGV[5])
local ttl        = tonumber(ARGV[6])

local tokens_raw     = redis.call('HGET', key, 'tokens')
local updated_raw    = redis.call('HGET', key, 'updatedAt')

local tokens
local updated = tonumber(updated_raw or '0')

if tokens_raw == nil or tokens_raw == false then
  tokens = capacity
else
  tokens = tonumber(tokens_raw)
  local elapsed = (updated <= now) and (now - updated) or 0
  tokens = math.min(capacity, tokens + elapsed * rate)
end

if tokens >= requested then
  local next_tokens = tokens - requested
  redis.call('HSET', key, 'tokens', tostring(next_tokens), 'updatedAt', tostring(now))
  redis.call('PEXPIRE', key, ttl)
  return {1, next_tokens, 0}
else
  local retry = (rate > 0) and math.ceil((requested - tokens) / rate) or intervalMs
  return {0, tokens, retry}
end
`;

export class RedisRateLimiter {
  private readonly redis: RateLimitRedisClient;
  private readonly prefix: string;
  private readonly localFallbackBurst: number;
  private readonly onFallback?: (err: unknown) => void;
  private readonly now: () => number;

  /**
   * Policy map (route → policy) — identical to `RateLimiter`. Policies are
   * stored here so `setPolicy` / `clearPolicy` / `policyFor` work without a
   * Redis round-trip.
   */
  private readonly policies = new Map<string, RateLimitPolicy>();

  /**
   * Per-agent × route fallback buckets used only when Redis is unreachable.
   * They are NOT persisted. They exist solely to provide a small admission
   * window during transient outages rather than immediately failing hard.
   */
  private readonly fallbackBuckets = new Map<
    string,
    { tokens: number; updatedAtMs: number }
  >();

  /**
   * Whether we are currently in a Redis-down fallback episode.
   * Transitions from false → true trigger `onFallback`.
   */
  private inFallback = false;

  constructor(options: RedisRateLimiterOptions) {
    this.redis = options.redis;
    this.prefix = options.keyPrefix ?? 'rl:v1';
    this.localFallbackBurst = options.localFallbackBurst ?? 5;
    this.onFallback = options.onFallback;
    this.now = options.now ?? (() => Date.now());
  }

  // ── Policy management (identical surface to RateLimiter) ──────────

  /** Install or replace the policy for a route. Rejects invalid policies. */
  setPolicy(route: string, policy: Partial<RateLimitPolicy>): void {
    const normalized = normalizeRateLimitPolicy(policy);
    this.policies.set(route, normalized);
    // Wipe stale fallback buckets for this route so a policy change takes
    // effect immediately even during a Redis outage.
    const suffix = `\u0000${route}`;
    for (const key of this.fallbackBuckets.keys()) {
      if (key.endsWith(suffix)) this.fallbackBuckets.delete(key);
    }
  }

  /** Remove the policy (and fallback buckets) for a route. */
  clearPolicy(route: string): void {
    this.policies.delete(route);
    const suffix = `\u0000${route}`;
    for (const key of this.fallbackBuckets.keys()) {
      if (key.endsWith(suffix)) this.fallbackBuckets.delete(key);
    }
  }

  /** The policy currently in force for a route, if any. */
  policyFor(route: string): RateLimitPolicy | undefined {
    return this.policies.get(route);
  }

  // ── Core admission ─────────────────────────────────────────────────

  /**
   * Attempt to consume `tokens` for `agentId` on `route`.
   *
   * - Hits Redis first with an atomic Lua script.
   * - On any Redis error: falls back to a small per-instance local bucket
   *   (fail open) and fires `onFallback` once per outage episode.
   * - No policy → unconditionally allowed.
   */
  async consume(
    agentId: string,
    route: string,
    tokens = 1,
  ): Promise<RateLimitDecision> {
    const policy = this.policies.get(route);
    if (!policy) {
      return { allowed: true, retryAfterMs: 0, remaining: Infinity, limit: Infinity };
    }

    const capacity = policy.requestsPerInterval + policy.burstAllowance;
    const ratePerMs = policy.requestsPerInterval / policy.intervalMs;

    try {
      const result = await this.evalScript(agentId, route, policy, capacity, ratePerMs, tokens);
      // Successful Redis call — clear fallback flag.
      this.inFallback = false;
      return result;
    } catch (err) {
      return this.fallback(err, agentId, route, policy, capacity, ratePerMs, tokens);
    }
  }

  // ── Private helpers ────────────────────────────────────────────────

  private bucketKey(agentId: string, route: string): string {
    return `${this.prefix}:${route}:${agentId}`;
  }

  private async evalScript(
    agentId: string,
    route: string,
    policy: RateLimitPolicy,
    capacity: number,
    ratePerMs: number,
    tokens: number,
  ): Promise<RateLimitDecision> {
    const key = this.bucketKey(agentId, route);
    // Keep the key alive for 2× the interval so idle agents don't accumulate
    // ghost entries, but active ones are never evicted mid-window.
    const ttlMs = policy.intervalMs * 2;
    const nowMs = this.now();

    const raw = await this.redis.eval(RATE_LIMIT_LUA, {
      keys: [key],
      arguments: [
        String(capacity),
        String(ratePerMs),
        String(policy.intervalMs),
        String(tokens),
        String(nowMs),
        String(ttlMs),
      ],
    });

    if (!Array.isArray(raw) || raw.length < 3) {
      throw new Error(`RedisRateLimiter: unexpected script result: ${String(raw)}`);
    }

    const allowed = Number(raw[0]) === 1;
    const remaining = Number(raw[1]);
    const retryAfterMs = Number(raw[2]);

    return { allowed, retryAfterMs: allowed ? 0 : retryAfterMs, remaining, limit: capacity };
  }

  /**
   * Consume from the per-instance fallback bucket.
   *
   * The fallback bucket has a capacity of `localFallbackBurst` and refills at
   * the same rate as the policy. This deliberately caps per-instance burst
   * admission to `localFallbackBurst` during outages rather than the full
   * policy capacity, so N instances admit at most N × localFallbackBurst
   * during a Redis outage — bounded, not unbounded.
   */
  private fallback(
    err: unknown,
    agentId: string,
    route: string,
    policy: RateLimitPolicy,
    capacity: number,
    ratePerMs: number,
    tokens: number,
  ): RateLimitDecision {
    if (!this.inFallback) {
      this.inFallback = true;
      this.onFallback?.(err);
    }

    const fallbackCapacity = Math.min(capacity, this.localFallbackBurst);
    const key = `${agentId}\u0000${route}`;
    const nowMs = this.now();

    const existing = this.fallbackBuckets.get(key);
    const elapsed =
      existing && existing.updatedAtMs <= nowMs ? nowMs - existing.updatedAtMs : 0;
    const tokensNow = existing
      ? Math.min(fallbackCapacity, existing.tokens + elapsed * ratePerMs)
      : fallbackCapacity;

    if (tokensNow >= tokens) {
      const next = Math.max(0, tokensNow - tokens);
      this.fallbackBuckets.set(key, { tokens: next, updatedAtMs: nowMs });
      return { allowed: true, retryAfterMs: 0, remaining: next, limit: fallbackCapacity };
    }

    const retryAfterMs =
      ratePerMs > 0
        ? Math.ceil((tokens - tokensNow) / ratePerMs)
        : policy.intervalMs;
    return { allowed: false, retryAfterMs, remaining: tokensNow, limit: fallbackCapacity };
  }
}
