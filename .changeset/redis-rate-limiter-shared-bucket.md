---
"@syncro/metering": minor
---

Add `RedisRateLimiter` — a Redis-backed token-bucket limiter that shares one
bucket per agent × route across all gateway instances (Issue #1963).

Previously `RateLimiter` stored all state in process memory, so N instances
each handed out the full configured burst and buckets reset on deploy.
`RedisRateLimiter` fixes this with an atomic Lua script (`RATE_LIMIT_LUA`)
that reads, refills, and writes bucket state in a single `EVAL` call.

**Redis-down behaviour (documented and tested):** when Redis is unreachable
the limiter fails open with a small per-instance local bucket
(`localFallbackBurst`, default 5 tokens) and fires `onFallback` once per
outage episode. This keeps the gateway serving during transient Redis
interruptions without permanently bypassing rate limits.

**Wiring:** set `REDIS_RATE_LIMIT_URL` in the environment. The gateway falls
back to the in-memory `RateLimiter` automatically when the variable is absent.

New exports from `@syncro/metering`:
- `RedisRateLimiter`
- `RATE_LIMIT_LUA`
- `RateLimiterLike` (interface satisfied by both implementations)
- `RateLimitRedisClient`
- `RedisRateLimiterOptions`
