import type { DegradedPolicy } from '../../../packages/metering/src/degraded-admission';
import type { RateLimitPolicy } from '../../../packages/metering/src/rate-limit';
import type { PricingTier, RouteUnit } from './pricing';
import type { RoutePattern } from './route-pattern';

export type ProviderMode = 'staging' | 'production';

/**
 * A stored provider authentication credential (#1974).
 *
 * Never holds the plaintext key. `keyId` is the public, indexable prefix of the
 * key; `secretHash` is the SHA-256 of its secret portion. A provider keeps more
 * than one of these only while a rotation grace window is open: the superseded
 * credential stays valid until `expiresAt`, then stops authenticating.
 */
export interface ProviderSecretCredential {
  /** Public lookup id embedded in the key as its prefix. Not a secret. */
  keyId: string;
  /** SHA-256 hex digest of the key's secret portion. Never the plaintext. */
  secretHash: string;
  createdAt: string;
  /** When this credential stops authenticating. `null` = current, active key. */
  expiresAt: string | null;
}

/**
 * What a provider does while the meter's counter store is unavailable
 * (Issue #1444): fail open and serve unbilled, or fail closed and refuse.
 */
export type DegradedModePolicy = DegradedPolicy;

export interface ProviderRegistration {
  providerId: string;
  identity: string;
  payoutAddress: string;
  upstreamBaseUrl: string;
  agreementTerms: string;
  mode: ProviderMode;
  payoutVerified: boolean;
  payoutChallenges: PayoutChallenge[];
  /** Per-provider degraded-mode policy; platform default until overridden. */
  degradedMode: DegradedModePolicy;
  /**
   * Per-agent × route burst rate limit applied to every route this provider
   * registers unless the route overrides it (#1447). Platform default until
   * overridden — nothing is exempt silently.
   */
  rateLimit: RateLimitPolicy;
  /**
   * Authentication credentials for this provider (#1974). Only hashed secrets
   * are kept — never a plaintext key. Normally one active credential; a second
   * appears transiently during a rotation grace window.
   */
  secretCredentials: ProviderSecretCredential[];
  createdAt: string;
  updatedAt: string;
}

export interface PayoutChallenge {
  id: string;
  challenge: string;
  expiresAt: string;
}

/**
 * The only provider shape that may leave the API: a `ProviderRegistration`
 * without its authentication credentials (#1973, #1974). There is no secret or
 * secret hash on this type, so a route can never leak one by accident.
 */
export type ProviderView = Omit<ProviderRegistration, 'secretCredentials'>;

/**
 * Strip the provider authentication secret before a provider object is
 * serialized into a response (#1973).
 *
 * The secret is returned exactly once — at registration (or rotation) — and
 * never by any read or update route, where it would otherwise reach browser
 * devtools, logs, support screenshots and response-logging proxies.
 *
 * The allowlist is explicit so a new sensitive field on `ProviderRegistration`
 * is never exposed implicitly; adding a field is a deliberate, reviewed change.
 */
export function toProviderView(provider: ProviderRegistration): ProviderView {
  return {
    providerId: provider.providerId,
    identity: provider.identity,
    payoutAddress: provider.payoutAddress,
    upstreamBaseUrl: provider.upstreamBaseUrl,
    agreementTerms: provider.agreementTerms,
    mode: provider.mode,
    payoutVerified: provider.payoutVerified,
    payoutChallenges: provider.payoutChallenges,
    degradedMode: provider.degradedMode,
    rateLimit: provider.rateLimit,
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
  };
}

export interface RegisteredRoute {
  routeId: string;
  providerId: string;
  pathPattern: string;
  method: string;
  unit: RouteUnit;
  /** Integer stroops per billable unit (fallback when tiers are absent). */
  priceStroops: number;
  /** Free units included on each call. */
  freeUnits?: number;
  /** Marginal price tiers after free units. */
  tiers?: PricingTier[];
  /** Hard admission maximum used to reserve before an upstream call. */
  maxBillableUnits: number;
  quantityExtractor: string;
  scopeKey: string;
  /** Per-route rate-limit override; falls back to the provider default (#1447). */
  rateLimit?: RateLimitPolicy;
  /**
   * Compiled pattern matcher for this route — built once at registration so
   * matching never rebuilds a RegExp on the hot path (#1959).  Not serialised
   * to JSON.
   */
  compiledPattern: RoutePattern;
  createdAt: string;
}

/**
 * A published price for one route. Versions are append-only: a later version
 * does not rewrite an earlier one, and a call is priced by the version whose
 * `effectiveFrom` was already in the past when the call was metered.
 */
export interface RateCardVersion {
  versionId: string;
  providerId: string;
  routeId: string;
  sequence: number;
  label: string;
  /** Integer stroops per billable unit (fallback when tiers are absent). */
  priceStroops: number;
  freeUnits?: number;
  tiers?: PricingTier[];
  unit: RouteUnit;
  maxBillableUnits: number;
  quantityExtractor: string;
  pathPattern: string;
  method: string;
  effectiveFrom: string;
  createdAt: string;
}

export interface ProviderRouteView extends RegisteredRoute {
  /** Version that prices calls metered at `applicableAt`. */
  applicableVersion: RateCardVersion | null;
}

export type SettlementStatus = 'settled' | 'unsettled' | 'in_dispute';

export interface ProviderSettlement {
  settlementId: string;
  providerId: string;
  agentId?: string;
  originalReceiptId?: string;
  refundId?: string;
  routeId: string;
  receiptId: string;
  method: string;
  pathPattern: string;
  unit: RouteUnit;
  quantity: number;
  /** Unit price of the rate-card version that applied when the call was metered. */
  priceStroops: number;
  amount: number;
  rateCardVersion: string;
  rateCardEffectiveFrom: string;
  status: SettlementStatus;
  meteredAt: string;
  channelId: string;
  /** Agent that made the paid call; optional for settlements recorded before attribution was added. */
  agentId?: string;
}

/** Three buckets, kept separate. There is no combined total. */
export interface ProviderRevenue {
  settled: number;
  unsettled: number;
  inDispute: number;
}

export interface AgentRegistryGrant {
  agentId: string;
  scopes: string[];
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface ScopeCheckRequest {
  agentId: string;
  routeScope: string;
}

export type ScopeRejectionCode =
  | 'missing_scope'
  | 'grant_expired'
  | 'grant_revoked'
  | 'grant_not_found'
  | 'registry_unavailable';

/**
 * The agent registry answered, and the agent has no grant: never registered,
 * or revoked (revocation removes the on-chain entry). This is an auth
 * failure, not a registry outage, so the enforcer maps it to
 * `grant_not_found` rather than `registry_unavailable`.
 */
export class GrantNotFoundError extends Error {
  constructor(readonly agentId: string) {
    super('grant not found');
    this.name = 'GrantNotFoundError';
  }
}

export class ScopeRejectionError extends Error {
  readonly code: ScopeRejectionCode;

  constructor(code: ScopeRejectionCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type MeterDegradedReason = 'fail_closed' | 'exposure_ceiling';

/**
 * The counter store is down and the provider's policy says this call must not
 * be served unbilled — either because it fails closed by configuration, or
 * because its unbilled-exposure budget for this outage is spent (#1444).
 *
 * Mapped to HTTP 503 with `GATEWAY_METER_DEGRADED` and `Retry-After`, which
 * the SDK already treats as retryable with a 10s delay.
 */
export class MeterDegradedError extends Error {
  readonly code = 'GATEWAY_METER_DEGRADED';
  readonly status = 503;
  readonly retryAfterSeconds = 10;
  readonly reason: MeterDegradedReason;
  readonly providerId: string;

  constructor(reason: MeterDegradedReason, providerId: string) {
    super(
      reason === 'fail_closed'
        ? 'metering is degraded and this provider fails closed'
        : 'metering is degraded and this provider exhausted its unbilled exposure budget',
    );
    this.name = 'MeterDegradedError';
    this.reason = reason;
    this.providerId = providerId;
  }
}

/**
 * The agent outran its per-route burst budget (#1447): "slow down", not "out
 * of money". Mapped to HTTP 429 `GATEWAY_RATE_LIMITED` with a `Retry-After`
 * hint — deliberately distinguishable from `GatewayMeterInsufficientError`
 * (402, `GATEWAY_METER_INSUFFICIENT`) so a client can back off instead of
 * giving up, and re-fund instead of retrying.
 */
export class MeterRateLimitedError extends Error {
  readonly code = 'GATEWAY_RATE_LIMITED';
  readonly status = 429;
  readonly retryable = true;
  readonly action = 'wait';
  /** Headroom in milliseconds: how long until the next request may pass. */
  readonly retryAfterMs: number;
  readonly route: string;

  constructor(route: string, retryAfterMs: number) {
    super(`per-agent rate limit exceeded on ${route}: retry after ${retryAfterMs}ms`);
    this.name = 'MeterRateLimitedError';
    this.route = route;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * The agent has no metering headroom left (#1447): "out of money", not "slow
 * down". Mapped to HTTP 402 `GATEWAY_METER_INSUFFICIENT` — the taxonomy code
 * v2's `AdmissionService` already emits — which the SDK treats as a hard,
 * non-retryable failure, so the agent refills instead of hammering.
 */
export class MeterInsufficientFundsError extends Error {
  readonly code = 'GATEWAY_METER_INSUFFICIENT';
  readonly status = 402;
  readonly retryable = false;
  readonly action = 'fund';
  readonly route: string;
  readonly available: number;
  readonly needed: number;
  readonly limit: number;

  constructor(route: string, available: number, needed: number, limit: number) {
    super(
      `metering cap exceeded on ${route}: ${available} available, ${needed} needed ` +
        `(limit ${limit})`,
    );
    this.name = 'MeterInsufficientFundsError';
    this.route = route;
    this.available = available;
    this.needed = needed;
    this.limit = limit;
  }
}

/**
 * The provider's upstream could not be reached or did not answer: an
 * infrastructure failure on our side, not a bad request (#1617). Mapped to
 * HTTP 503 `GATEWAY_UPSTREAM_UNAVAILABLE`, which the SDK retries.
 */
export class UpstreamUnavailableError extends Error {
  readonly code = 'GATEWAY_UPSTREAM_UNAVAILABLE';
  readonly status = 503;

  constructor() {
    super('upstream request failed');
    this.name = 'UpstreamUnavailableError';
  }
}

/**
 * A request-shaped failure in the paid-call path (unknown provider, unregistered
 * route): safe to report as `GATEWAY_BAD_REQUEST` without echoing which internal
 * lookup value was missing (#1617).
 */
export class PaidCallRequestError extends Error {
  readonly code = 'GATEWAY_BAD_REQUEST';
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'PaidCallRequestError';
  }
}

/**
 * The named provider does not exist. Extends `PaidCallRequestError` so the
 * paid-call path still classifies it as `GATEWAY_BAD_REQUEST`, while provider
 * routes can map it to a stable 404 `PROVIDER_NOT_FOUND`.
 */
export class ProviderNotFoundError extends PaidCallRequestError {
  constructor() {
    super('provider not found');
    this.name = 'ProviderNotFoundError';
  }
}

/**
 * FX boundary (#1418). The gateway owns the rate; callers never supply it.
 * Carries the rate plus provenance so the receipt can record which rate was
 * used and when it was observed (#1613).
 */
export interface FxRateQuote {
  rate: number;
  source: string;
  observedAt: string;
}

export type FxRateProvider = () => Promise<FxRateQuote> | FxRateQuote;

export interface PaidReceiptPayload {
  receiptId: string;
  requestHash: string;
  route: string;
  unit: string;
  quantity: number;
  amount: number;
  rateCardVersion: string;
  fxRate: number;
  fxSource: string;
  fxObservedAt: string;
  channelId: string;
  stateNonce: number;
  timestamp: string;
  signerPublicKey: string;
  keyId: string;
}

export interface PaidReceipt extends PaidReceiptPayload {
  signature: string;
}

export interface RefundReceiptPayload {
  refundId: string;
  originalReceiptId: string;
  providerId: string;
  agentId: string;
  channelId: string;
  stateNonce: number;
  amount: number;
  reason: string;
  timestamp: string;
  signerPublicKey: string;
  keyId: string;
}

export interface RefundReceipt extends RefundReceiptPayload {
  signature: string;
}

/**
 * A pending payout address change that has been verified but is still
 * within the cooling-off window. Settlements during this window continue
 * to go to the old address.
 */
export interface PendingPayoutChange {
  changeId: string;
  providerId: string;
  oldAddress: string;
  newAddress: string;
  challengeId: string;
  requestedBy: string;
  requestedAt: string;
  coolsDownUntil: string;
  status: 'pending' | 'applied' | 'cancelled';
}
