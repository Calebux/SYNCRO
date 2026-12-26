import { Router, Request, Response, NextFunction } from 'express';
import { join } from 'node:path';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { InMemoryProviderStore } from '../v3/provider-store';
import { receiptService } from '../v3/receipt-runtime';
import { ScopeEnforcer } from '../v3/scope-enforcer';
import { InMemoryAgentRegistryReader, UpstreamCaller, V3GatewayService } from '../v3/gateway-service';
import { counterStoreHealth } from '../v3/counter-store-health';
import { createDegradedAlertHandler } from '../v3/degraded-alerts';
import { InMemoryMeter } from '../../../packages/metering/src/meter';
import { DegradedAdmissionController } from '../../../packages/metering/src/degraded-admission';
import { FileDegradedUsageLog, type DegradedUsageStore } from '../../../packages/metering/src/degraded-log';
import { RateLimiter } from '../../../packages/metering/src/rate-limit';
import { RedisRateLimiter } from '../../../packages/metering/src/redis-rate-limit';
import { sendGatewayError } from '../errors/gateway-error-response';
import { sendProviderError } from '../errors/provider-error-response';
import { authenticateProvider } from '../middleware/provider-auth';
import type { ProviderAuthenticatedRequest } from '../middleware/provider-auth';
import { getRequestId } from '../middleware/requestContext';
import type { RequestWithContext } from '../middleware/requestContext';
import { ROUTE_UNITS, calculateChargeStroops, roundBillableUnits } from '../v3/pricing';
import { FxRateProvider, FxRateQuote, toProviderView } from '../v3/types';
import { resolvePayoutCoolingOffMs } from '../constants/payout';
import logger from '../config/logger';
import { supabase } from '../config/database';
import { PostgresDegradedUsageLog } from '../services/usage/postgres-degraded-usage-log';

const degradedModeFields = {
  failMode: z.enum(['fail_open', 'fail_closed']).optional(),
  /** Value the provider may serve unbilled during one outage (#1444). */
  exposureCeiling: z.number().finite().min(0).optional(),
};

const rateLimitFields = {
  /** Requests allowed per interval at steady state (#1447). */
  requestsPerInterval: z.number().finite().min(0).optional(),
  /** Length of the interval in milliseconds (#1447). */
  intervalMs: z.number().finite().positive().optional(),
  /** Burst headroom refilled at the same rate (#1447). */
  burstAllowance: z.number().finite().min(0).optional(),
};

/**
 * SSRF guard (#1612). Provider `upstreamBaseUrl` values are attacker-supplied
 * and the gateway proxies to them from inside its own network, so we must
 * reject anything that resolves to loopback, RFC1918, link-local, or cloud
 * metadata ranges — for both IPv4 and IPv6 — and re-check at call time to
 * defeat DNS rebinding.
 */
const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map((p) => Number(p));
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isBlockedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  const inRange = (base: string, bits: number) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  };
  return (
    inRange('0.0.0.0', 8) || // "this" network
    inRange('10.0.0.0', 8) || // RFC1918
    inRange('100.64.0.0', 10) || // CGNAT
    inRange('127.0.0.0', 8) || // loopback
    inRange('169.254.0.0', 16) || // link-local + AWS/GCP metadata
    inRange('172.16.0.0', 12) || // RFC1918
    inRange('192.0.0.0', 24) || // IETF protocol assignments
    inRange('192.168.0.0', 16) || // RFC1918
    inRange('198.18.0.0', 15) || // benchmarking
    inRange('224.0.0.0', 4) || // multicast
    inRange('240.0.0.0', 4) // reserved + broadcast
  );
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d) — unwrap and check the embedded IPv4.
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIpv4(mapped[1]);
  if (lower === '::' || lower === '::1') return true; // unspecified / loopback
  if (lower.startsWith('fe80:')) return true; // link-local
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local
  if (lower.startsWith('ff')) return true; // multicast
  if (lower.startsWith('64:ff9b:')) return true; // NAT64
  return false;
}

function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true; // unparseable — fail closed
}

/**
 * Resolve and validate an upstream URL, returning the address that passed the
 * SSRF check (#1949).
 */
async function resolveSafeUpstream(rawUrl: string): Promise<{ url: URL; address: string; family: number }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('upstreamBaseUrl is not a valid URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('upstreamBaseUrl must use http or https');
  }
  if (process.env.NODE_ENV === 'production' && url.protocol !== 'https:') {
    throw new Error('upstreamBaseUrl must use https in production');
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) throw new Error('upstreamBaseUrl is missing a hostname');
  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.internal') || hostname.endsWith('.local')) {
    throw new Error('upstreamBaseUrl points at a blocked host');
  }
  if (isIP(hostname)) {
    if (isBlockedAddress(hostname)) {
      throw new Error('upstreamBaseUrl resolves to a blocked address');
    }
    return { url, address: hostname, family: isIP(hostname) };
  }
  let addresses: { address: string; family?: number }[];
  try {
    addresses = await lookup(hostname, { all: true });
  } catch {
    throw new Error('upstreamBaseUrl hostname could not be resolved');
  }
  if (addresses.length === 0) {
    throw new Error('upstreamBaseUrl hostname could not be resolved');
  }
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      throw new Error('upstreamBaseUrl resolves to a blocked address');
    }
  }
  const chosen = addresses[0];
  return { url, address: chosen.address, family: chosen.family ?? isIP(chosen.address) };
}

async function assertSafeUpstream(rawUrl: string): Promise<void> {
  await resolveSafeUpstream(rawUrl);
}

const registerProviderSchema = z.object({
  identity: z.string().min(1),
  payoutAddress: z.string().min(1),
  upstreamBaseUrl: z.string().url(),
  agreementTerms: z.string().min(1),
  mode: z.enum(['staging', 'production']).default('staging'),
  degradedMode: z.object(degradedModeFields).optional(),
  /** Per-provider per-route burst limit; platform default until overridden (#1447). */
  rateLimit: z.object(rateLimitFields).optional(),
});

const pricingTierSchema = z.object({
  upToUnits: z.number().int().positive().safe().nullable(),
  priceStroops: z.number().int().positive().safe(),
});

const registerRouteSchema = z.object({
  pathPattern: z.string().min(1),
  method: z.string().min(1),
  unit: z.enum(ROUTE_UNITS),
  priceStroops: z.number().int().positive().safe(),
  freeUnits: z.number().int().nonnegative().safe().optional(),
  tiers: z.array(pricingTierSchema).min(1).optional(),
  maxBillableUnits: z.number().int().positive().safe().optional(),
  quantityExtractor: z.string().min(1).default('constant:1'),
  /** Per-route rate-limit override; inherits the provider default (#1447). */
  rateLimit: z.object(rateLimitFields).optional(),
});

const reviseRouteSchema = z
  .object({
    pathPattern: z.string().min(1).optional(),
    method: z.string().min(1).optional(),
    unit: z.enum(ROUTE_UNITS).optional(),
    priceStroops: z.number().int().positive().safe().optional(),
    freeUnits: z.number().int().nonnegative().safe().optional(),
    tiers: z.array(pricingTierSchema).min(1).optional(),
    maxBillableUnits: z.number().int().positive().safe().optional(),
    quantityExtractor: z.string().min(1).optional(),
    effectiveFrom: z.string().datetime().optional(),
    rateLimit: z.object(rateLimitFields).optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'at least one route field is required',
  });

const pricingSimulationSchema = z.object({
  routeId: z.string().uuid(),
  source: z.enum(['historical', 'hypothetical']),
  priceStroops: z.number().int().positive().safe(),
  freeUnits: z.number().int().nonnegative().safe().default(0),
  tiers: z.array(pricingTierSchema).min(1).optional(),
  platformFeeBps: z.number().int().min(0).max(10_000).default(0),
  traffic: z.array(z.object({
    agentId: z.string().min(1),
    calls: z.number().int().positive().max(100_000).safe(),
    unitsPerCall: z.number().finite().nonnegative(),
  })).optional(),
}).refine((value) => value.source !== 'hypothetical' || (value.traffic?.length ?? 0) > 0, {
  message: 'hypothetical traffic requires at least one agent profile',
  path: ['traffic'],
});

const refundSchema = z.object({
  originalReceiptId: z.string().min(1),
  amount: z.number().int().positive().safe(),
  reason: z.string().trim().min(1).max(500).optional(),
  refundId: z.string().min(1).optional(),
  stateNonce: z.number().int().nonnegative().safe().optional(),
});

const dryRunRouteSchema = z.object({
  method: z.string().min(1),
  path: z.string().min(1),
});

const payoutAddressSchema = z.object({
  payoutAddress: z.string().min(1),
  challengeId: z.string().uuid().optional(),
});

const payoutChangeChallengeSchema = z.object({
  newAddress: z.string().min(1),
});

const payoutChangeVerifySchema = z.object({
  signature: z.string().min(1),
});

const payoutChangeSchema = z.object({
  newAddress: z.string().min(1),
  challengeId: z.string().uuid(),
});

function routeParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function sendServiceError(res: Response, error: unknown) {
  const message = error instanceof Error ? error.message : 'request failed';
  const status = message === 'provider not found' || message === 'route not found' ? 404 : 400;
  return res.status(status).json({ error: message });
}

function sendRouteRegistrationError(res: Response, error: unknown) {
  const message = error instanceof Error ? error.message : 'registration failed';
  if (message === 'route already registered for provider') {
    return res.status(409).json({ error: message });
  }
  return sendServiceError(res, error);
}

/**
 * Provider auth + authorization middleware for `:providerId` routes.
 *
 * - 401 when no `x-provider-key` header is present or the key is invalid.
 * - 403 when the authenticated provider does not own the `:providerId` in the route.
 *
 * The gateway's own paid-call endpoint (`POST /gateway/paid`) and
 * challenge endpoints are excluded from this guard because they use
 * agent-level auth / are intentionally public.
 */
function requireProviderAuth(req: Request, res: Response, next: NextFunction): void {
  const providerId = routeParam(req.params.providerId);
  if (!providerId) {
    return res.status(400).json({ error: 'providerId is required' });
  }

  const authenticatedProviderId = (req as any).provider?.providerId;
  if (!authenticatedProviderId) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Provider authentication required',
    });
  }

  if (authenticatedProviderId !== providerId) {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Provider does not own the requested resource',
    });
  }

  next();
}

/**
 * Audit context for payout-change actions (#1972).
 *
 * The actor is the authenticated provider established by
 * `authenticateProvider`, never the spoofable `x-syncro-agent-id` header the
 * routes used to trust. The request id and source IP are recorded alongside
 * it so the audit trail pins the change to a specific request and origin.
 *
 * Callers must sit behind `requireProviderAuth`, which guarantees
 * `req.provider` is populated.
 */
function payoutAuditContext(req: Request): {
  requestedBy: string;
  correlationId?: string;
  ipAddress?: string;
  userAgent?: string;
} {
  const providerId = (req as ProviderAuthenticatedRequest).provider?.providerId;
  if (!providerId) {
    // requireProviderAuth rejects unauthenticated callers before we get here;
    // this is defence in depth so we never fall back to an untrusted value.
    throw new Error('provider authentication required');
  }
  return {
    requestedBy: providerId,
    correlationId: getRequestId() ?? (req as RequestWithContext).requestId,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string | undefined,
  };
}

const paidCallSchema = z.object({
  providerId: z.string().uuid(),
  path: z.string().min(1),
  upstreamMethod: z.string().min(1).default('POST'),
  channelId: z.string().min(1),
  stateNonce: z.number().int().nonnegative(),
  body: z.unknown().optional(),
});

/**
 * Default FX boundary used when no provider is injected. Reads the rate from
 * the gateway's own configuration (rate card / FX oracle), never from the
 * request. Fails closed if the configured rate is invalid.
 */
const defaultFxRateProvider: FxRateProvider = () => {
  const raw = process.env.GATEWAY_FX_RATE;
  if (raw === undefined || raw === '') {
    // No FX configured: charges are in the channel's own unit, so the
    // receipt records that no conversion was applied.
    return { rate: 1, source: 'none', observedAt: new Date().toISOString() };
  }
  const rate = Number(raw);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error('gateway FX rate is misconfigured');
  }
  return {
    rate,
    source: process.env.GATEWAY_FX_RATE_SOURCE ?? 'gateway-config',
    observedAt: new Date().toISOString(),
  };
};

const grantSchema = z.object({
  agentId: z.string().min(1),
  scopes: z.array(z.string().min(1)).min(1),
  expiresAt: z.string().datetime().nullable().optional(),
  revokedAt: z.string().datetime().nullable().optional(),
});

const degradedModePolicySchema = z
  .object(degradedModeFields)
  .refine((value) => value.failMode !== undefined || value.exposureCeiling !== undefined, {
    message: 'at least one policy field is required',
  });

const rateLimitPolicySchema = z
  .object(rateLimitFields)
  .refine(
    (value) =>
      value.requestsPerInterval !== undefined ||
      value.intervalMs !== undefined ||
      value.burstAllowance !== undefined,
    {
      message: 'at least one policy field is required',
    },
  );

const registryReader = new InMemoryAgentRegistryReader();
const providerStore = new InMemoryProviderStore();
const scopeEnforcer = new ScopeEnforcer(registryReader);
const MAX_UPSTREAM_REDIRECTS = 3;

const upstreamCaller: UpstreamCaller = {
  async call({ upstreamBaseUrl, method, path, body }) {
    const runtimeFetch = (globalThis as unknown as { fetch?: (...args: any[]) => Promise<any> }).fetch;
    if (!runtimeFetch) {
      throw new Error('fetch is not available in this runtime');
    }
    const base = new URL(upstreamBaseUrl);
    const target = new URL(path, upstreamBaseUrl);

    // Origin guard (#1950): the assembled target must stay on the provider's
    // registered host. A protocol-relative or absolute path that slipped
    // through validation would silently point elsewhere.
    if (target.origin !== base.origin) {
      throw new Error(
        `upstream target origin ${target.origin} does not match registered origin ${base.origin}`,
      );
    }

    let currentUrl = target.toString();
    let currentMethod = method.toUpperCase();
    let currentBody = body;

    for (let hop = 0; hop <= MAX_UPSTREAM_REDIRECTS; hop += 1) {
      // Re-check the target on every call and every redirect hop (#1949).
      await resolveSafeUpstream(currentUrl);

      const response = await runtimeFetch(currentUrl, {
        method: currentMethod,
        headers: { 'content-type': 'application/json' },
        body: currentBody === undefined ? undefined : JSON.stringify(currentBody),
        // Never follow redirects automatically: a public upstream could
        // answer 302 Location: http://10.0.0.5/ and we would follow it.
        redirect: 'manual',
      });

      const status = response.status;
      if (status >= 300 && status < 400 && status !== 304) {
        const location = response.headers?.get?.('location');
        if (!location) {
          throw new Error('upstream returned a redirect without a Location header');
        }
        if (hop === MAX_UPSTREAM_REDIRECTS) {
          throw new Error('upstream redirected too many times');
        }
        // Resolve the redirect target relative to the current URL, then loop
        // so the next hop is re-validated by `resolveSafeUpstream`.
        currentUrl = new URL(location, currentUrl).toString();
        if (status === 303 || ((status === 301 || status === 302) && currentMethod !== 'GET' && currentMethod !== 'HEAD')) {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        continue;
      }

      // Read the body exactly once — a consumed body stream cannot be read
      // again, so the try/json + catch/text pattern is broken for any
      // non-JSON upstream (#1952).
      const rawContentType = response.headers?.get?.('content-type') ?? '';
      // Normalise to the bare media type, no parameters (e.g. strip "; charset=utf-8").
      const contentType = rawContentType.split(';')[0].trim().toLowerCase() || undefined;

      let payload: unknown;
      if (status === 204 || status === 304) {
        // No-Content / Not-Modified: body is empty by spec; don't attempt to read it.
        payload = null;
      } else if (contentType?.includes('json')) {
        // Read as text then parse so a malformed JSON body becomes a thrown
        // SyntaxError rather than a "Body is unusable" error on a double-read.
        const text = await response.text();
        payload = text.length === 0 ? null : JSON.parse(text);
      } else if (
        contentType !== undefined &&
        (contentType.startsWith('text/') || contentType === 'application/xml' || contentType === 'application/x-www-form-urlencoded')
      ) {
        payload = await response.text();
      } else {
        // Binary or unknown — read into a Buffer so it passes through unchanged.
        const ab = await response.arrayBuffer();
        payload = Buffer.from(ab);
      }

      return {
        status,
        body: payload,
        contentType,
      };
    }

    throw new Error('upstream redirected too many times');
  },
};

/**
 * Degraded usage log (Issue #1964).
 *
 * Default: PostgresDegradedUsageLog — writes to the shared `degraded_usage_log`
 * Postgres table so records from every instance are visible to reconciliation
 * and survive redeployment. The table already exists (migration
 * 20261005000000_usage_reconciliation.sql).
 *
 * File fallback: set METER_DEGRADED_LOG_BACKEND=file (and
 * METER_DEGRADED_LOG_PATH to a mounted volume path in production). Only safe
 * on single-instance deployments with persistent storage. Production boot
 * fails fast when this is chosen with the default under-process.cwd() path
 * (see validateEnv in config/env.ts).
 *
 * Every record is tagged with INSTANCE_ID so reconciliation can confirm it
 * has seen records from every live instance during an outage.
 */
function buildDegradedUsageLog(): DegradedUsageStore & { filePath?: string } {
  const backend = process.env.METER_DEGRADED_LOG_BACKEND ?? 'postgres';

  if (backend === 'file') {
    const path =
      process.env.METER_DEGRADED_LOG_PATH ??
      join(process.cwd(), 'data', 'metering', 'degraded-usage.jsonl');
    logger.info('[gateway] Using file-backed degraded usage log', { path });
    return new FileDegradedUsageLog(path);
  }

  logger.info('[gateway] Using Postgres-backed degraded usage log');
  return new PostgresDegradedUsageLog(supabase);
}

const degradedUsageLog = buildDegradedUsageLog();

/**
 * Counter-store outage admission (#1444). The policy is per provider — cheap
 * high-volume routes fail open within a budget, expensive ones fail closed —
 * and every transition pages the operator.
 */
const degradedAdmission = new DegradedAdmissionController({
  isCounterStoreAvailable: () => counterStoreHealth.isAvailable(),
  log: degradedUsageLog,
  onEvent: createDegradedAlertHandler(),
});

/**
 * Per-agent × route burst rate limiting (#1447 / #1963).
 *
 * When `REDIS_RATE_LIMIT_URL` is set the limiter uses Redis so all gateway
 * instances share one bucket per agent × route — a single-process `RateLimiter`
 * would let N instances each hand out the full burst. The env-var is optional:
 * single-process deployments and tests that don't set it fall back to the
 * in-memory implementation automatically.
 *
 * Redis-down behaviour: `RedisRateLimiter` fails open with a small per-instance
 * local bucket (default 5 tokens) and logs one warning per outage episode via
 * `WARN [rate-limiter] Redis unreachable — falling back to local bucket`.
 * See packages/metering/src/redis-rate-limit.ts for the full policy rationale.
 */
function buildRateLimiter(): RateLimiter | RedisRateLimiter {
  const redisUrl = process.env.REDIS_RATE_LIMIT_URL;
  if (!redisUrl) return new RateLimiter();

  // Lazy-require node-redis so the import does not fail in environments where
  // the package is not installed (e.g. the Jest backend suite which mocks it).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createClient } = require('redis') as typeof import('redis');
  const client = createClient({ url: redisUrl });
  // Fire-and-forget connect; the limiter falls back to local buckets until
  // Redis is ready, so a startup race does not block request handling.
  client.connect().catch((err: unknown) => {
    console.warn('[rate-limiter] Redis connect failed', err);
  });

  return new RedisRateLimiter({
    redis: client as any,
    keyPrefix: process.env.REDIS_RATE_LIMIT_PREFIX ?? 'rl:v1',
    localFallbackBurst: Number(process.env.RATE_LIMIT_FALLBACK_BURST ?? '5'),
    onFallback: (err) => {
      console.warn('[rate-limiter] Redis unreachable — falling back to local bucket', err);
    },
  });
}

const rateLimiter = buildRateLimiter();
const meter = new InMemoryMeter();

const service = new V3GatewayService(
  providerStore,
  scopeEnforcer,
  receiptService,
  upstreamCaller,
  meter,
  degradedAdmission,
  rateLimiter,
);

const router = Router();

// Provider auth middleware applied to all :providerId routes below.
// POST /providers (registration) is intentionally excluded — providers
// don't have a providerId yet.
router.use('/providers/:providerId', authenticateProvider(providerStore));

// ── Provider registration (public — no providerId yet) ──────────────

router.post('/providers', async (req: Request, res: Response) => {
  const parsed = registerProviderSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    await assertSafeUpstream(parsed.data.upstreamBaseUrl);
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : 'invalid upstreamBaseUrl' });
  }
  const { provider, secret } = service.registerProvider(parsed.data);
  // The authentication secret is returned exactly once — here, at registration
  // (#1973, #1974). Only its hash is stored; every other route returns
  // `toProviderView(provider)`, which carries no secret.
  return res.status(201).json({
    data: { ...toProviderView(provider), providerSecret: secret },
  });
});

// ── Provider key rotation (owner only) ──────────────────────────────

/**
 * Rotate the provider's authentication key (#1974). Issues a new key and keeps
 * the current one valid for a grace window so the provider can switch over
 * without downtime. Like registration, the new secret is returned exactly once.
 */
router.post('/providers/:providerId/rotate-secret', requireProviderAuth, (req: Request, res: Response) => {
  try {
    const { provider, secret } = service.rotateProviderSecret(routeParam(req.params.providerId));
    return res.status(201).json({
      data: { ...toProviderView(provider), providerSecret: secret },
    });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

// ── Provider read (owner only) ──────────────────────────────────────

router.get('/providers/:providerId', requireProviderAuth, (req: Request, res: Response) => {
  try {
    return res.json({ data: toProviderView(service.readProvider(routeParam(req.params.providerId))) });
  } catch (error) {
    return sendProviderError(res, error);
  }
});

// ── Mutating provider routes (owner only) ──────────────────────────

router.patch('/providers/:providerId/payout-address', requireProviderAuth, async (req: Request, res: Response) => {
  const parsed = payoutAddressSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  if (!parsed.data.challengeId) {
    return res.status(400).json({ error: 'challengeId is required — a verified payout challenge is needed before changing the payout address' });
  }
  try {
    const change = await service.createPendingPayoutChange({
      providerId: routeParam(req.params.providerId),
      newAddress: parsed.data.payoutAddress,
      challengeId: parsed.data.challengeId,
      coolingOffMs: resolvePayoutCoolingOffMs(),
      ...payoutAuditContext(req),
    });
    return res.status(201).json({ data: change });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

// ── Payout change flow (owner only) ─────────────────────────────────

/**
 * Step 1: issue a one-time challenge bound to this provider and the new
 * address. Step 2: the new address signs it. Only then is the returned
 * challengeId accepted by POST /payout-change, and only once.
 */
router.post('/providers/:providerId/payout-change-challenge', requireProviderAuth, (req: Request, res: Response) => {
  const parsed = payoutChangeChallengeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    const challenge = service.createPayoutChangeChallenge(routeParam(req.params.providerId), parsed.data.newAddress);
    return res.status(201).json({ data: challenge });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

router.post('/providers/:providerId/payout-change-challenge/:challengeId/verify', requireProviderAuth, (req: Request, res: Response) => {
  const parsed = payoutChangeVerifySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    service.verifyPayoutChangeChallenge(
      routeParam(req.params.providerId),
      routeParam(req.params.challengeId),
      parsed.data.signature,
    );
    return res.json({ data: { challengeId: routeParam(req.params.challengeId), verified: true } });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

router.post('/providers/:providerId/payout-change', requireProviderAuth, async (req: Request, res: Response) => {
  const parsed = payoutChangeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    const change = await service.createPendingPayoutChange({
      providerId: routeParam(req.params.providerId),
      newAddress: parsed.data.newAddress,
      challengeId: parsed.data.challengeId,
      coolingOffMs: resolvePayoutCoolingOffMs(),
      ...payoutAuditContext(req),
    });
    return res.status(201).json({ data: change });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

router.post('/providers/:providerId/payout-change/:changeId/cancel', requireProviderAuth, async (req: Request, res: Response) => {
  try {
    const change = await service.cancelPendingPayoutChange({
      providerId: routeParam(req.params.providerId),
      changeId: routeParam(req.params.changeId),
      ...payoutAuditContext(req),
    });
    return res.json({ data: change });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

router.post('/providers/:providerId/payout-change/:changeId/apply', requireProviderAuth, async (req: Request, res: Response) => {
  try {
    const provider = await service.applyPendingPayoutChange({
      providerId: routeParam(req.params.providerId),
      changeId: routeParam(req.params.changeId),
      ...payoutAuditContext(req),
    });
    return res.json({ data: toProviderView(provider) });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

/**
 * Re-policy what this provider does while the counter store is down (#1444):
 * fail open (serve unbilled) or fail closed (refuse), and how much value it
 * may serve unbilled during a single outage.
 */
router.patch('/providers/:providerId/degraded-mode-policy', requireProviderAuth, (req: Request, res: Response) => {
  const parsed = degradedModePolicySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    const provider = service.updateDegradedModePolicy(
      routeParam(req.params.providerId),
      parsed.data,
    );
    return res.json({ data: provider.degradedMode });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'update failed';
    if (message === 'no degraded mode changes') {
      return res.status(400).json({ error: message });
    }
    return sendServiceError(res, error);
  }
});

/**
 * Re-policy this provider's per-route burst limits (#1447). Routes with their
 * own override keep it; routes inheriting the provider default pick up the
 * change immediately.
 */
router.patch('/providers/:providerId/rate-limit', requireProviderAuth, (req: Request, res: Response) => {
  const parsed = rateLimitPolicySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    const provider = service.updateRateLimit(
      routeParam(req.params.providerId),
      parsed.data,
    );
    return res.json({ data: provider.rateLimit });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'update failed';
    if (message === 'no rate limit changes') {
      return res.status(400).json({ error: message });
    }
    return sendServiceError(res, error);
  }
});

/**
 * Current degraded posture for the authenticated provider (#1444, #1975).
 *
 * Provider-scoped: the caller must present its `x-provider-key`, and the
 * response carries only its own unbilled-exposure counters — never another
 * provider's numbers, the platform totals, or the server-side log path. The
 * shared outage flags (`degraded`, `outageId`, `enteredAt`,
 * `counterStoreAvailable`) are included so the provider can interpret them.
 */
router.get('/gateway/degraded', authenticateProvider(providerStore), (req: Request, res: Response) => {
  const providerId = (req as ProviderAuthenticatedRequest).provider?.providerId;
  if (!providerId) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Provider authentication required',
    });
  }

  const snapshot = degradedAdmission.snapshot();
  const provider = snapshot.providers.find((entry) => entry.providerId === providerId) ?? null;

  return res.json({
    data: {
      degraded: snapshot.degraded,
      outageId: snapshot.outageId,
      enteredAt: snapshot.enteredAt,
      counterStoreAvailable: counterStoreHealth.isAvailable(),
      provider,
    },
  });
});

// ── Provider-scoped read routes (owner only) ───────────────────────

router.get('/providers/:providerId/routes', requireProviderAuth, (req: Request, res: Response) => {
  try {
    return res.json({ data: service.listRoutes(routeParam(req.params.providerId)) });
  } catch (error) {
    return sendProviderError(res, error);
  }
});

router.patch('/providers/:providerId/routes/:routeId', requireProviderAuth, (req: Request, res: Response) => {
  const parsed = reviseRouteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    const result = service.reviseRoute(routeParam(req.params.providerId), routeParam(req.params.routeId), parsed.data);
    return res.json({ data: result });
  } catch (error) {
    return sendRouteRegistrationError(res, error);
  }
});

router.get('/providers/:providerId/rate-cards', requireProviderAuth, (req: Request, res: Response) => {
  try {
    return res.json({ data: service.listRateCards(routeParam(req.params.providerId)) });
  } catch (error) {
    return sendProviderError(res, error);
  }
});

router.post('/providers/:providerId/pricing-simulator', requireProviderAuth, (req: Request, res: Response) => {
  const parsed = pricingSimulationSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

  try {
    const providerId = routeParam(req.params.providerId);
    const route = service.listRoutes(providerId).find((item) => item.routeId === parsed.data.routeId);
    if (!route) return res.status(404).json({ error: 'route not found' });
    const current = route.applicableVersion;
    if (!current) return res.status(409).json({ error: 'route has no applicable rate-card version' });

    const profiles = new Map<string, {
      agentId: string;
      calls: number;
      quantities: number[] | null;
      unitsPerCall: number | null;
    }>();
    if (parsed.data.source === 'historical') {
      for (const settlement of service.listSettlements(providerId).filter((row) => row.routeId === parsed.data.routeId)) {
        // New settlements retain the authenticated agent identity. Keep a
        // channel-scoped fallback for historical records created before attribution.
        const key = settlement.agentId ? `agent:${settlement.agentId}` : `legacy-channel:${settlement.channelId || 'unknown-channel'}`;
        const profile = profiles.get(key) ?? {
          agentId: settlement.agentId || `Unattributed (${settlement.channelId || 'unknown channel'})`,
          calls: 0,
          quantities: [],
          unitsPerCall: null,
        };
        profile.calls += 1;
        profile.quantities!.push(settlement.quantity);
        profiles.set(key, profile);
      }
    } else {
      for (const traffic of parsed.data.traffic ?? []) {
        profiles.set(traffic.agentId, {
          agentId: traffic.agentId,
          calls: traffic.calls,
          quantities: null,
          unitsPerCall: traffic.unitsPerCall,
        });
      }
    }

    const draftSchedule = { freeUnits: parsed.data.freeUnits, tiers: parsed.data.tiers };
    const currentSchedule = { freeUnits: current.freeUnits ?? 0, tiers: current.tiers };
    const rows = [...profiles.values()].map((profile) => {
      const draftGross = profile.quantities
        ? profile.quantities.reduce((sum, quantity) => sum + calculateChargeStroops(parsed.data.priceStroops, roundBillableUnits(quantity), draftSchedule), 0)
        : calculateChargeStroops(parsed.data.priceStroops, roundBillableUnits(profile.unitsPerCall ?? 0), draftSchedule) * profile.calls;
      const currentGross = profile.quantities
        ? profile.quantities.reduce((sum, quantity) => sum + calculateChargeStroops(current.priceStroops, roundBillableUnits(quantity), currentSchedule), 0)
        : calculateChargeStroops(current.priceStroops, roundBillableUnits(profile.unitsPerCall ?? 0), currentSchedule) * profile.calls;
      if (!Number.isSafeInteger(draftGross) || !Number.isSafeInteger(currentGross)) {
        throw new RangeError('projected revenue exceeds safe integer stroops');
      }
      const fee = Number((BigInt(draftGross) * BigInt(parsed.data.platformFeeBps)) / 10_000n);
      if (!Number.isSafeInteger(fee)) throw new RangeError('projected fee exceeds safe integer stroops');
      return {
        agentId: profile.agentId,
        calls: profile.calls,
        draftGrossStroops: draftGross,
        draftPlatformFeeStroops: fee,
        draftProviderNetStroops: draftGross - fee,
        currentGrossStroops: currentGross,
        differenceStroops: draftGross - currentGross,
      };
    });
    const totals = rows.reduce((sum, row) => ({
      calls: sum.calls + row.calls,
      draftGrossStroops: sum.draftGrossStroops + row.draftGrossStroops,
      draftPlatformFeeStroops: sum.draftPlatformFeeStroops + row.draftPlatformFeeStroops,
      draftProviderNetStroops: sum.draftProviderNetStroops + row.draftProviderNetStroops,
      currentGrossStroops: sum.currentGrossStroops + row.currentGrossStroops,
      differenceStroops: sum.differenceStroops + row.differenceStroops,
    }), { calls: 0, draftGrossStroops: 0, draftPlatformFeeStroops: 0, draftProviderNetStroops: 0, currentGrossStroops: 0, differenceStroops: 0 });
    if (Object.values(totals).some((value) => !Number.isSafeInteger(value))) {
      throw new RangeError('projected totals exceed safe integer precision');
    }

    return res.json({ data: {
      source: parsed.data.source,
      feeRateBps: parsed.data.platformFeeBps,
      feeIsEstimate: true,
      currentRateCardVersion: current.versionId,
      rows,
      totals,
    } });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

router.get('/providers/:providerId/settlements', requireProviderAuth, (req: Request, res: Response) => {
  try {
    return res.json({ data: service.listSettlements(routeParam(req.params.providerId)) });
  } catch (error) {
    return sendProviderError(res, error);
  }
});

router.post('/providers/:providerId/refunds', requireProviderAuth, async (req: Request, res: Response) => {
  const parsed = refundSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    const result = await service.refundReceipt({
      providerId: routeParam(req.params.providerId),
      ...parsed.data,
    });
    return res.status(201).json({ data: result });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

router.get('/providers/:providerId/refunds/:refundId', requireProviderAuth, (req: Request, res: Response) => {
  const receipt = service.getRefundReceipt(routeParam(req.params.refundId));
  if (!receipt || receipt.providerId !== routeParam(req.params.providerId)) {
    return res.status(404).json({ error: 'refund receipt not found' });
  }
  return res.json({ data: receipt });
});

router.get('/providers/:providerId/revenue', requireProviderAuth, (req: Request, res: Response) => {
  try {
    return res.json({ data: service.revenue(routeParam(req.params.providerId)) });
  } catch (error) {
    return sendProviderError(res, error);
  }
});

// ── Challenge endpoints (provider authentication applied by router-level middleware) ──

router.post('/providers/:providerId/payout-challenge', (req: Request, res: Response) => {
  try {
    const result = service.createPayoutChallenge(routeParam(req.params.providerId));
    return res.json({ data: result });
  } catch (error) {
    return res.status(404).json({ error: error instanceof Error ? error.message : 'not found' });
  }
});

router.post('/providers/:providerId/payout-verify', (req: Request, res: Response) => {
  const signature = req.body?.signature;
  if (typeof signature !== 'string' || signature.length === 0) {
    return res.status(400).json({ error: 'signature is required' });
  }
  try {
    const provider = service.verifyPayoutChallenge(routeParam(req.params.providerId), signature);
    return res.json({ data: toProviderView(provider) });
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : 'verification failed' });
  }
});

// ── Mutating route registration (owner only) ────────────────────────

router.post('/providers/:providerId/routes', requireProviderAuth, (req: Request, res: Response) => {
  const parsed = registerRouteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    const route = service.registerRoute({
      providerId: routeParam(req.params.providerId),
      ...parsed.data,
    });
    return res.status(201).json({ data: route });
  } catch (error) {
    return sendRouteRegistrationError(res, error);
  }
});

router.post('/providers/:providerId/routes/dry-run', requireProviderAuth, (req: Request, res: Response) => {
  const parsed = dryRunRouteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }
  try {
    const match = service.dryRunRoute(
      routeParam(req.params.providerId),
      parsed.data.method,
      parsed.data.path,
    );
    if (!match) {
      return res.status(404).json({ error: 'no matching route' });
    }
    return res.json({ data: match });
  } catch (error) {
    return sendServiceError(res, error);
  }
});

// ── Gateway paid call (agent auth, not provider auth) ──────────────

router.post('/gateway/paid', async (req: Request, res: Response) => {
  const parsed = paidCallSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  const agentId = req.header('x-syncro-agent-id');
  if (!agentId) {
    return res.status(401).json({ error: 'missing x-syncro-agent-id' });
  }

  let fxRateQuote: FxRateQuote;
  try {
    fxRateQuote = await defaultFxRateProvider();
  } catch {
    return res.status(500).json({ error: 'gateway FX rate is misconfigured' });
  }

  try {
    const result = await service.processPaidCall({
      providerId: parsed.data.providerId,
      method: parsed.data.upstreamMethod,
      path: parsed.data.path,
      body: parsed.data.body,
      query: req.query as Record<string, unknown>,
      agentId,
      fxRateQuote,
      channelId: parsed.data.channelId,
      stateNonce: parsed.data.stateNonce,
    });

    const receiptUrl = `/api/v3/receipts/${result.receipt.receiptId}`;
    if (result.inlineReceiptHeader) {
      res.setHeader('X-SYNCRO-RECEIPT', result.inlineReceiptHeader);
    }
    res.setHeader('X-SYNCRO-RECEIPT-URL', receiptUrl);
    // The call was served while the counter store was down: tell the agent so
    // it can decide whether to keep going on a meter it cannot see (#1444).
    if (result.meterDegraded) {
      res.setHeader('X-Meter-Degraded', '1');
    }
    // Proxy the upstream body with the correct content-type (#1952).
    // For JSON (or absent content-type, which is our own legacy), use res.json()
    // so the envelope is serialised correctly. For everything else, send the
    // raw body as-is so text, CSV, images, etc. reach the caller unchanged.
    // 204/304 carry no body by spec — only send the status.
    const ct = result.upstream.contentType;
    if (result.upstream.status === 204 || result.upstream.status === 304) {
      return res.status(result.upstream.status).end();
    }
    if (!ct || ct.includes('json')) {
      return res.status(result.upstream.status).json(result.upstream.body);
    }
    return res
      .status(result.upstream.status)
      .type(ct)
      .send(result.upstream.body as string | Buffer);
  } catch (error) {
    // Everything that reaches here is classified against the shared gateway
    // taxonomy (#1617): the client gets a stable `code`/status and the
    // taxonomy's public message, while the internal `message` is logged with
    // the request id and never echoed back.
    return sendGatewayError(res, error);
  }
});

router.post('/registry/grants', (req: Request, res: Response) => {
  if (process.env.ENABLE_TESTNET_ACTIONS !== 'true') {
    return res.status(403).json({
      error: 'grant seeding is disabled outside testnet staging mode',
    });
  }

  const parsed = grantSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.flatten() });
  }

  registryReader.setGrant({
    agentId: parsed.data.agentId,
    scopes: parsed.data.scopes,
    expiresAt: parsed.data.expiresAt ?? null,
    revokedAt: parsed.data.revokedAt ?? null,
  });
  scopeEnforcer.invalidate(parsed.data.agentId);
  return res.status(201).json({ data: parsed.data });
});

// Receipt lookup stays public (deliberate decision, documented in route registry)
router.get('/refunds/:refundId', (req: Request, res: Response) => {
  const receipt = service.getRefundReceipt(routeParam(req.params.refundId));
  if (!receipt) return res.status(404).json({ error: 'refund receipt not found' });
  return res.json({ data: receipt });
});

router.get('/receipts/:receiptId', async (req: Request, res: Response) => {
  try {
    const receipt = await service.getReceipt(routeParam(req.params.receiptId));
    if (!receipt) {
      return res.status(404).json({ error: 'receipt not found' });
    }
    return res.json({ data: receipt });
  } catch (error) {
    return res.status(500).json({
      error: error instanceof Error ? error.message : 'Failed to retrieve receipt',
    });
  }
});

export default router;
export {
  registryReader,
  service as v3GatewayService,
  degradedAdmission,
  degradedUsageLog,
  rateLimiter,
  meter,
  providerStore,
  resolveSafeUpstream,
};
