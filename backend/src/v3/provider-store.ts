import { randomUUID } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { DEFAULT_DEGRADED_POLICY } from '../../../packages/metering/src/degraded-admission';
import { normalizeRateLimitPolicy, type RateLimitPolicy } from '../../../packages/metering/src/rate-limit';
import {
  DegradedModePolicy,
  PendingPayoutChange,
  ProviderMode,
  ProviderRegistration,
  ProviderRevenue,
  ProviderRouteView,
  ProviderSecretCredential,
  ProviderSettlement,
  RateCardVersion,
  RegisteredRoute,
  SettlementStatus,
} from './types';
import { assertPositiveSafeInteger, parseQuantityExtractor, ROUTE_UNITS, validatePricingSchedule, type PricingTier, type RouteUnit } from './pricing';
import { generateProviderKey, parseProviderKey, secretMatchesHash } from './provider-credentials';
import { compilePattern } from './route-pattern';
export { compilePattern, type RoutePattern } from './route-pattern';

/** Default rotation grace window: a superseded key keeps working for 24h. */
export const DEFAULT_SECRET_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Result of minting a provider key (#1974). The plaintext `secret` is present
 * only here, to be returned to the provider exactly once; it is never stored.
 */
export interface IssuedProviderCredential {
  provider: ProviderRegistration;
  secret: string;
}

export interface RegisterProviderInput {
  identity: string;
  payoutAddress: string;
  upstreamBaseUrl: string;
  agreementTerms: string;
  mode: ProviderMode;
  /** Optional override of the platform degraded-mode default (#1444). */
  degradedMode?: Partial<DegradedModePolicy>;
  /** Optional override of the platform per-route rate-limit default (#1447). */
  rateLimit?: Partial<RateLimitPolicy>;
}

/** Patch for the per-provider degraded-mode policy (#1444). */
export interface UpdateDegradedModePolicyInput {
  failMode?: DegradedModePolicy['failMode'];
  exposureCeiling?: number;
}

/** Patch for the per-provider rate-limit policy (#1447). */
export interface UpdateRateLimitInput {
  requestsPerInterval?: number;
  intervalMs?: number;
  burstAllowance?: number;
}

export interface RegisterRouteInput {
  providerId: string;
  pathPattern: string;
  method: string;
  unit: RouteUnit;
  /** Integer stroops per billable unit. */
  priceStroops: number;
  freeUnits?: number;
  tiers?: PricingTier[];
  maxBillableUnits?: number;
  quantityExtractor: string;
  /** Optional per-route rate-limit override; inherits the provider default (#1447). */
  rateLimit?: Partial<RateLimitPolicy>;
}

export interface ReviseRouteInput {
  pathPattern?: string;
  method?: string;
  unit?: RouteUnit;
  priceStroops?: number;
  freeUnits?: number;
  tiers?: PricingTier[];
  maxBillableUnits?: number;
  quantityExtractor?: string;
  effectiveFrom?: string;
  /** Replaces the route's rate-limit override; omit to keep it (#1447). */
  rateLimit?: Partial<RateLimitPolicy>;
}

export interface RecordSettlementInput {
  providerId: string;
  agentId?: string;
  originalReceiptId?: string;
  refundId?: string;
  routeId: string;
  receiptId: string;
  method: string;
  pathPattern: string;
  unit: string;
  quantity: number;
  priceStroops: number;
  amount: number;
  rateCardVersion: string;
  rateCardEffectiveFrom: string;
  status: SettlementStatus;
  meteredAt: string;
  channelId: string;
  agentId?: string;
}

/** Input for creating a pending payout address change (requires verified challenge). */
export interface CreatePayoutChangeInput {
  providerId: string;
  newAddress: string;
  challengeId: string;
  /** Audit actor — the authenticated provider id (#1972). */
  requestedBy: string;
  coolingOffMs: number;
  /** Request id recorded on the audit entry (#1972). */
  correlationId?: string;
  /** Source IP recorded on the audit entry (#1972). */
  ipAddress?: string;
  userAgent?: string;
}

/** Input for cancelling a pending payout address change. */
export interface CancelPayoutChangeInput {
  providerId: string;
  changeId: string;
  /** Audit actor — the authenticated provider id (#1972). */
  requestedBy: string;
  /** Request id recorded on the audit entry (#1972). */
  correlationId?: string;
  /** Source IP recorded on the audit entry (#1972). */
  ipAddress?: string;
  userAgent?: string;
}

/** Input for applying a pending payout address change after the cooling-off window. */
export interface ApplyPayoutChangeInput {
  providerId: string;
  changeId: string;
  /** Audit actor — the authenticated provider id (#1972). */
  requestedBy: string;
  /** Request id recorded on the audit entry (#1972). */
  correlationId?: string;
  /** Source IP recorded on the audit entry (#1972). */
  ipAddress?: string;
  userAgent?: string;
}

/**
 * Input for an operator override that shortens a pending payout change's
 * cooling-off window (#1971). `coolingOffMs` must already be floored by the
 * caller; the store only ever brings an apply time forward.
 */
export interface ShortenPayoutChangeCoolingOffInput {
  changeId: string;
  coolingOffMs: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeMethod(method: string): string {
  return method.trim().toUpperCase();
}

function buildScopeKey(method: string, pathPattern: string): string {
  return `${normalizeMethod(method)}:${pathPattern}`;
}

/**
 * Validate a degraded-mode policy and fill in the platform default (#1444).
 *
 * Invalid values are rejected rather than coerced: a typo'd ceiling is a
 * revenue-integrity bug, and silently falling back to the default would hide
 * it until the next outage.
 */
function normalizeDegradedMode(input: Partial<DegradedModePolicy> | undefined): DegradedModePolicy {
  const policy: DegradedModePolicy = { ...DEFAULT_DEGRADED_POLICY, ...(input ?? {}) };

  if (policy.failMode !== 'fail_open' && policy.failMode !== 'fail_closed') {
    throw new Error('degradedMode.failMode must be fail_open or fail_closed');
  }
  if (typeof policy.exposureCeiling !== 'number' || !Number.isFinite(policy.exposureCeiling) || policy.exposureCeiling < 0) {
    throw new Error('degradedMode.exposureCeiling must be a finite number greater than or equal to 0');
  }
  return policy;
}

/** A route lifecycle change observed by the store (issue #1700). */
export interface ProviderRouteChangeEvent {
  kind: 'created' | 'updated' | 'deleted';
  oldRoute: RegisteredRoute | null;
  newRoute: RegisteredRoute | null;
  /** `versionId` of the rate-card version taking effect (updates only). */
  rateCardVersion?: string;
}

/**
 * Sink for route change events. Wire it to `auditProviderRouteEvent` so every
 * create, update, and delete lands in the hash-chained audit log with the old
 * and new price and extractor.
 */
export type ProviderRouteAuditSink = (event: ProviderRouteChangeEvent) => void;

/** How long a payout-change challenge stays valid after it is issued. */
export const PAYOUT_CHANGE_CHALLENGE_TTL_MS = 10 * 60 * 1000;

/**
 * A one-time challenge that proves control of a *new* payout address. It is
 * bound to one provider and one address, must be signed by that address, and
 * can be spent on exactly one payout change.
 */
export interface PayoutChangeChallenge {
  challengeId: string;
  providerId: string;
  newAddress: string;
  /** The exact text the new address must sign. */
  challenge: string;
  issuedAt: string;
  expiresAt: string;
  verifiedAt: string | null;
  usedAt: string | null;
}

export class InMemoryProviderStore {
  private readonly providers = new Map<string, ProviderRegistration>();
  private readonly routes = new Map<string, RegisteredRoute>();
  private readonly rateCards = new Map<string, RateCardVersion>();
  private readonly settlements = new Map<string, ProviderSettlement>();
  private readonly pendingPayoutChanges = new Map<string, PendingPayoutChange>();
  /** Index from a key's public `keyId` to its provider, for O(1) auth lookup. */
  private readonly credentialIndex = new Map<string, string>();
  private readonly payoutChangeChallenges = new Map<string, PayoutChangeChallenge>();
  private readonly auditSink?: ProviderRouteAuditSink;
  private readonly clock: () => number;

  constructor(auditSink?: ProviderRouteAuditSink, clock: () => number = Date.now) {
    this.auditSink = auditSink;
    this.clock = clock;
  }

  private emitRouteChange(event: ProviderRouteChangeEvent): void {
    this.auditSink?.(event);
  }

  registerProvider(input: RegisterProviderInput): IssuedProviderCredential {
    const providerId = randomUUID();
    const createdAt = nowIso();
    const minted = generateProviderKey();
    const record: ProviderRegistration = {
      providerId,
      secretCredentials: [
        { keyId: minted.keyId, secretHash: minted.secretHash, createdAt, expiresAt: null },
      ],
      identity: input.identity,
      payoutAddress: input.payoutAddress,
      upstreamBaseUrl: input.upstreamBaseUrl,
      agreementTerms: input.agreementTerms,
      mode: input.mode,
      payoutVerified: false,
      payoutChallenges: [],
      degradedMode: normalizeDegradedMode(input.degradedMode),
      rateLimit: normalizeRateLimitPolicy(input.rateLimit),
      createdAt,
      updatedAt: createdAt,
    };
    this.providers.set(providerId, record);
    this.credentialIndex.set(minted.keyId, providerId);
    return { provider: record, secret: minted.key };
  }

  getProvider(providerId: string): ProviderRegistration | null {
    return this.providers.get(providerId) ?? null;
  }

  /**
   * Look up a provider by a presented key (for provider auth). The key's public
   * prefix selects a single credential via the index; the secret is then
   * verified in constant time against the stored hash. Expired (rotated-out,
   * past grace) credentials never authenticate.
   */
  getProviderBySecret(key: string): ProviderRegistration | null {
    const parsed = parseProviderKey(key);
    if (!parsed) return null;
    const providerId = this.credentialIndex.get(parsed.keyId);
    if (!providerId) return null;
    const provider = this.providers.get(providerId);
    if (!provider) return null;
    const credential = provider.secretCredentials.find((c) => c.keyId === parsed.keyId);
    if (!credential) return null;
    if (this.isExpired(credential, this.clock())) return null;
    if (!secretMatchesHash(parsed.secret, credential.secretHash)) return null;
    return provider;
  }

  /**
   * Rotate a provider's key (#1974). A fresh key is issued and becomes the
   * active credential; the previously active key(s) keep working until
   * `graceMs` has elapsed, so a provider can roll the new key out without an
   * outage. The new plaintext key is returned exactly once.
   */
  rotateProviderSecret(
    providerId: string,
    graceMs: number = DEFAULT_SECRET_GRACE_MS,
  ): IssuedProviderCredential {
    const provider = this.getProvider(providerId);
    if (!provider) {
      throw new Error('provider not found');
    }
    const now = this.clock();
    const grace = Math.max(0, graceMs);
    const graceExpiry = new Date(now + grace).toISOString();
    for (const credential of provider.secretCredentials) {
      if (credential.expiresAt === null) {
        credential.expiresAt = graceExpiry;
      }
    }
    const minted = generateProviderKey();
    provider.secretCredentials.push({
      keyId: minted.keyId,
      secretHash: minted.secretHash,
      createdAt: new Date(now).toISOString(),
      expiresAt: null,
    });
    this.credentialIndex.set(minted.keyId, providerId);
    this.pruneExpiredCredentials(provider, now);
    provider.updatedAt = new Date(now).toISOString();
    this.providers.set(providerId, provider);
    return { provider, secret: minted.key };
  }

  private isExpired(credential: ProviderSecretCredential, now: number): boolean {
    return credential.expiresAt !== null && Date.parse(credential.expiresAt) <= now;
  }

  /** Drop credentials whose grace window has fully elapsed, and their index entries. */
  private pruneExpiredCredentials(provider: ProviderRegistration, now: number): void {
    provider.secretCredentials = provider.secretCredentials.filter((credential) => {
      if (this.isExpired(credential, now)) {
        this.credentialIndex.delete(credential.keyId);
        return false;
      }
      return true;
    });
  }

  saveProvider(provider: ProviderRegistration): void {
    provider.updatedAt = nowIso();
    this.providers.set(provider.providerId, provider);
  }

  updatePayoutAddress(providerId: string, payoutAddress: string): ProviderRegistration {
    const provider = this.getProvider(providerId);
    if (!provider) {
      throw new Error('provider not found');
    }
    const nextAddress = payoutAddress.trim();
    if (!nextAddress) {
      throw new Error('payout address is required');
    }
    if (provider.payoutAddress === nextAddress) {
      return provider;
    }
    provider.payoutAddress = nextAddress;
    provider.payoutVerified = false;
    provider.payoutChallenges = [];
    this.saveProvider(provider);
    return provider;
  }

  /**
   * Issue a one-time challenge for moving this provider's payouts to
   * `newAddress`. The caller must sign `challenge` with the new address's key
   * and pass the signature to `verifyPayoutChangeChallenge` before the
   * returned `challengeId` is accepted by `createPendingPayoutChange`.
   */
  issuePayoutChangeChallenge(
    providerId: string,
    newAddress: string,
    ttlMs: number = PAYOUT_CHANGE_CHALLENGE_TTL_MS,
  ): Pick<PayoutChangeChallenge, 'challengeId' | 'challenge' | 'expiresAt'> {
    if (!this.getProvider(providerId)) {
      throw new Error('provider not found');
    }
    const address = newAddress.trim();
    try {
      Keypair.fromPublicKey(address);
    } catch {
      throw new Error('new payout address is not a valid Stellar public key');
    }
    const challengeId = randomUUID();
    const issuedAt = nowIso();
    const record: PayoutChangeChallenge = {
      challengeId,
      providerId,
      newAddress: address,
      challenge: `syncro-payout-change:${providerId}:${address}:${challengeId}`,
      issuedAt,
      expiresAt: new Date(Date.parse(issuedAt) + ttlMs).toISOString(),
      verifiedAt: null,
      usedAt: null,
    };
    this.payoutChangeChallenges.set(challengeId, record);
    return { challengeId, challenge: record.challenge, expiresAt: record.expiresAt };
  }

  /**
   * Check that the new address signed the challenge, and mark it verified.
   * The signature is base64 over the exact `challenge` text.
   */
  verifyPayoutChangeChallenge(providerId: string, challengeId: string, signatureBase64: string): void {
    const record = this.usablePayoutChangeChallenge(providerId, challengeId);
    const verified = Keypair.fromPublicKey(record.newAddress).verify(
      Buffer.from(record.challenge),
      Buffer.from(signatureBase64, 'base64'),
    );
    if (!verified) {
      throw new Error('invalid payout change signature');
    }
    record.verifiedAt = nowIso();
  }

  /** The challenge, if it exists for this provider, is unexpired and unused. */
  private usablePayoutChangeChallenge(providerId: string, challengeId: string): PayoutChangeChallenge {
    const record = this.payoutChangeChallenges.get(challengeId);
    // A challenge issued to another provider is reported as unknown so its
    // existence does not leak across providers.
    if (!record || record.providerId !== providerId) {
      throw new Error('payout change challenge not found');
    }
    if (record.usedAt) {
      throw new Error('payout change challenge has already been used');
    }
    if (Date.parse(record.expiresAt) <= Date.now()) {
      throw new Error('payout change challenge has expired');
    }
    return record;
  }

  /**
   * Create a pending payout address change. Requires a verified
   * challenge id so that a compromised session alone cannot
   * redirect payouts. The change only takes effect after the
   * cooling-off window, during which settlements continue to the
   * old address.
   */
  createPendingPayoutChange(input: CreatePayoutChangeInput): PendingPayoutChange {
    const provider = this.getProvider(input.providerId);
    if (!provider) {
      throw new Error('provider not found');
    }
    if (!provider.payoutVerified) {
      throw new Error('payout address must be verified before a change can be requested');
    }
    const newAddress = input.newAddress.trim();
    if (!newAddress) {
      throw new Error('new payout address is required');
    }
    if (provider.payoutAddress === newAddress) {
      throw new Error('new payout address must differ from the current address');
    }
    const challenge = this.usablePayoutChangeChallenge(input.providerId, input.challengeId);
    if (challenge.newAddress !== newAddress) {
      throw new Error('payout change challenge was issued for a different address');
    }
    if (!challenge.verifiedAt) {
      throw new Error('payout change challenge has not been signed by the new address');
    }
    // Check for an existing pending change that hasn't been applied or cancelled yet
    const existingPending = [...this.pendingPayoutChanges.values()].find(
      (change) => change.providerId === input.providerId && change.status === 'pending',
    );
    if (existingPending) {
      throw new Error('a pending payout change already exists; cancel it first or wait for the cooling-off window');
    }

    // Spend the challenge only once every check has passed, so a rejected
    // request does not burn it.
    challenge.usedAt = nowIso();

    const changeId = randomUUID();
    const now = new Date().toISOString();
    const coolsDownUntil = new Date(Date.parse(now) + input.coolingOffMs).toISOString();
    const change: PendingPayoutChange = {
      changeId,
      providerId: input.providerId,
      oldAddress: provider.payoutAddress,
      newAddress: newAddress,
      challengeId: input.challengeId,
      requestedBy: input.requestedBy,
      requestedAt: now,
      coolsDownUntil,
      status: 'pending',
    };
    this.pendingPayoutChanges.set(changeId, change);
    return change;
  }

  /**
   * Cancel a pending payout address change during the cooling-off window.
   * The old address keeps receiving settlements.
   */
  cancelPendingPayoutChange(input: CancelPayoutChangeInput): PendingPayoutChange {
    const change = this.pendingPayoutChanges.get(input.changeId);
    if (!change) {
      throw new Error('pending payout change not found');
    }
    if (change.providerId !== input.providerId) {
      throw new Error('pending payout change does not belong to this provider');
    }
    if (change.status !== 'pending') {
      throw new Error('pending payout change is not in pending state');
    }
    change.status = 'cancelled';
    this.pendingPayoutChanges.set(input.changeId, change);
    return change;
  }

  /**
   * Operator override (#1971): bring a pending payout change's cooling-off
   * window forward. The new deadline is measured from the override, and the
   * call is a no-op when it would not actually shorten the existing window.
   * Callers must floor `coolingOffMs` and write an operator audit entry.
   */
  shortenPendingPayoutChangeCoolingOff(input: ShortenPayoutChangeCoolingOffInput): PendingPayoutChange {
    const change = this.pendingPayoutChanges.get(input.changeId);
    if (!change) {
      throw new Error('pending payout change not found');
    }
    if (change.status !== 'pending') {
      throw new Error('pending payout change is not in pending state');
    }
    const nextDeadline = new Date(Date.now() + input.coolingOffMs).toISOString();
    if (Date.parse(nextDeadline) >= Date.parse(change.coolsDownUntil)) {
      return change;
    }
    change.coolsDownUntil = nextDeadline;
    this.pendingPayoutChanges.set(input.changeId, change);
    return change;
  }

  /**
   * Apply a pending payout address change after the cooling-off window.
   * Settlements during the window went to the old address; after this
   * call, new settlements go to the new address.
   */
  applyPendingPayoutChange(input: ApplyPayoutChangeInput): ProviderRegistration {
    const change = this.pendingPayoutChanges.get(input.changeId);
    if (!change) {
      throw new Error('pending payout change not found');
    }
    if (change.status !== 'pending') {
      throw new Error('pending payout change is not in pending state');
    }
    // The cooling-off window is a server-side delay (#1610/#1971): refuse to
    // apply while it is still running, no matter how the change was created.
    if (Date.now() < Date.parse(change.coolsDownUntil)) {
      throw new Error('cooling-off window has not elapsed');
    }
    const provider = this.getProvider(change.providerId);
    if (!provider) {
      throw new Error('provider not found');
    }
    change.status = 'applied';
    this.pendingPayoutChanges.set(input.changeId, change);
    provider.payoutAddress = change.newAddress;
    provider.payoutVerified = false;
    provider.payoutChallenges = [];
    this.saveProvider(provider);
    return provider;
  }

  /**
   * Return a pending payout change for a provider, or null if none
   * exists or it is no longer pending.
   */
  getPendingPayoutChange(providerId: string): PendingPayoutChange | null {
    return (
      [...this.pendingPayoutChanges.values()].find(
        (change) => change.providerId === providerId && change.status === 'pending',
      ) ?? null
    );
  }

  /**
   * Return a pending payout change by id, or null if none exists or it is no
   * longer pending.
   */
  getPendingPayoutChangeById(changeId: string): PendingPayoutChange | null {
    const change = this.pendingPayoutChanges.get(changeId);
    return change && change.status === 'pending' ? change : null;
  }

  /**
   * Return all pending payout changes for a provider.
   */
  listPendingPayoutChanges(providerId: string): PendingPayoutChange[] {
    return [...this.pendingPayoutChanges.values()]
      .filter((change) => change.providerId === providerId)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  /**
   * Change how this provider behaves while the counter store is unavailable
   * (#1444): switch between fail-open and fail-closed, or re-budget the
   * maximum value it is willing to serve unbilled during one outage.
   */
  updateDegradedModePolicy(
    providerId: string,
    patch: UpdateDegradedModePolicyInput,
  ): ProviderRegistration {
    const provider = this.getProvider(providerId);
    if (!provider) {
      throw new Error('provider not found');
    }
    const next = normalizeDegradedMode({ ...provider.degradedMode, ...patch });
    if (
      next.failMode === provider.degradedMode.failMode &&
      next.exposureCeiling === provider.degradedMode.exposureCeiling
    ) {
      throw new Error('no degraded mode changes');
    }
    provider.degradedMode = next;
    this.saveProvider(provider);
    return provider;
  }

  /**
   * Change the per-agent x route burst budget for every route this provider
   * registers (#1447). Existing per-route overrides stand; routes without an
   * override inherit the new provider value immediately.
   */
  updateRateLimit(providerId: string, patch: UpdateRateLimitInput): ProviderRegistration {
    const provider = this.getProvider(providerId);
    if (!provider) {
      throw new Error('provider not found');
    }
    const next = normalizeRateLimitPolicy({ ...provider.rateLimit, ...patch });
    if (
      next.requestsPerInterval === provider.rateLimit.requestsPerInterval &&
      next.intervalMs === provider.rateLimit.intervalMs &&
      next.burstAllowance === provider.rateLimit.burstAllowance
    ) {
      throw new Error('no rate limit changes');
    }
    provider.rateLimit = next;
    this.saveProvider(provider);
    return provider;
  }

  registerRoute(input: RegisterRouteInput): RegisteredRoute {
    const method = normalizeMethod(input.method);
    const pattern = input.pathPattern.trim();
    validatePricingSchedule({ freeUnits: input.freeUnits, tiers: input.tiers }, input.priceStroops);
    if (!ROUTE_UNITS.includes(input.unit)) {
      throw new Error(`unit must be one of: ${ROUTE_UNITS.join(', ')}`);
    }
    // Validate the extractor grammar before persisting — a bad extractor would
    // only surface on the first paid call otherwise (#1951).
    parseQuantityExtractor(input.quantityExtractor);
    const maxBillableUnits = input.maxBillableUnits ?? 1;
    assertPositiveSafeInteger(maxBillableUnits, 'maxBillableUnits');
    if (input.quantityExtractor !== 'constant:1' && input.maxBillableUnits === undefined) {
      throw new Error('maxBillableUnits is required when quantity is measured after execution');
    }
    const duplicate = [...this.routes.values()].find(
      (route) => route.providerId === input.providerId && route.method === method && route.pathPattern === pattern,
    );
    if (duplicate) {
      throw new Error('route already registered for provider');
    }
    // Compile once; throws on an invalid pattern before anything is persisted.
    const compiledPattern = compilePattern(pattern);
    const routeId = randomUUID();
    const route: RegisteredRoute = {
      routeId,
      providerId: input.providerId,
      pathPattern: pattern,
      compiledPattern,
      method,
      unit: input.unit,
      priceStroops: input.priceStroops,
      freeUnits: input.freeUnits ?? 0,
      tiers: input.tiers?.map((tier) => ({ ...tier })),
      maxBillableUnits,
      quantityExtractor: input.quantityExtractor,
      scopeKey: buildScopeKey(input.method, pattern),
      rateLimit: input.rateLimit !== undefined ? normalizeRateLimitPolicy(input.rateLimit) : undefined,
      createdAt: nowIso(),
    };
    this.appendVersion(route, route.createdAt);
    this.routes.set(routeId, route);
    this.emitRouteChange({ kind: 'created', oldRoute: null, newRoute: { ...route } });
    return route;
  }

  listRoutes(providerId: string, atIso: string = nowIso()): ProviderRouteView[] {
    return [...this.routes.values()]
      .filter((route) => route.providerId === providerId)
      .map((route) => {
        const applicableVersion = this.applicableVersion(route.routeId, atIso);
        return {
          ...route,
          ...(applicableVersion
            ? {
                unit: applicableVersion.unit,
                priceStroops: applicableVersion.priceStroops,
                freeUnits: applicableVersion.freeUnits ?? 0,
                tiers: applicableVersion.tiers?.map((tier) => ({ ...tier })),
                maxBillableUnits: applicableVersion.maxBillableUnits,
                quantityExtractor: applicableVersion.quantityExtractor,
              }
            : {}),
          applicableVersion,
        };
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Publish a new rate-card version. The previous version is left unchanged,
   * so calls already metered keep the price that applied at that time.
   */
  reviseRoute(
    providerId: string,
    routeId: string,
    patch: ReviseRouteInput,
  ): { route: RegisteredRoute; version: RateCardVersion } {
    const existing = this.routes.get(routeId);
    if (!existing || existing.providerId !== providerId) {
      throw new Error('route not found');
    }

    const next: RegisteredRoute = {
      ...existing,
      pathPattern: patch.pathPattern?.trim() || existing.pathPattern,
      method: patch.method !== undefined ? normalizeMethod(patch.method) : existing.method,
      unit: patch.unit ?? existing.unit,
      priceStroops: patch.priceStroops !== undefined ? patch.priceStroops : existing.priceStroops,
      freeUnits: patch.freeUnits !== undefined ? patch.freeUnits : (existing.freeUnits ?? 0),
      tiers: patch.tiers !== undefined ? patch.tiers.map((tier) => ({ ...tier })) : existing.tiers?.map((tier) => ({ ...tier })),
      maxBillableUnits: patch.maxBillableUnits ?? existing.maxBillableUnits,
      quantityExtractor: patch.quantityExtractor?.trim() || existing.quantityExtractor,
      rateLimit:
        patch.rateLimit !== undefined
          ? normalizeRateLimitPolicy(patch.rateLimit)
          : existing.rateLimit,
    };
    // Recompile whenever the pattern changes.
    const nextPattern = next.pathPattern;
    next.compiledPattern =
      nextPattern === existing.pathPattern ? existing.compiledPattern : compilePattern(nextPattern);
    next.scopeKey = buildScopeKey(next.method, next.pathPattern);

    validatePricingSchedule({ freeUnits: next.freeUnits, tiers: next.tiers }, next.priceStroops);
    assertPositiveSafeInteger(next.maxBillableUnits, 'maxBillableUnits');
    if (!ROUTE_UNITS.includes(next.unit)) throw new Error(`unit must be one of: ${ROUTE_UNITS.join(', ')}`);
    // Validate the extractor grammar before persisting (#1951).
    parseQuantityExtractor(next.quantityExtractor);
    if (next.quantityExtractor !== 'constant:1' && patch.maxBillableUnits === undefined && existing.maxBillableUnits === 1) {
      throw new Error('maxBillableUnits is required when quantity is measured after execution');
    }
    if (!next.pathPattern || !next.method || !next.unit || !next.quantityExtractor) {
      throw new Error('route fields must not be empty');
    }

    const duplicate = [...this.routes.values()].find(
      (route) =>
        route.routeId !== existing.routeId &&
        route.providerId === providerId &&
        route.method === next.method &&
        route.pathPattern === next.pathPattern,
    );
    if (duplicate) {
      throw new Error('route already registered for provider');
    }

    const unchanged =
      next.pathPattern === existing.pathPattern &&
      next.method === existing.method &&
      next.unit === existing.unit &&
      next.priceStroops === existing.priceStroops &&
      (next.freeUnits ?? 0) === (existing.freeUnits ?? 0) &&
      JSON.stringify(next.tiers ?? []) === JSON.stringify(existing.tiers ?? []) &&
      next.maxBillableUnits === existing.maxBillableUnits &&
      next.quantityExtractor === existing.quantityExtractor &&
      next.rateLimit?.requestsPerInterval === existing.rateLimit?.requestsPerInterval &&
      next.rateLimit?.intervalMs === existing.rateLimit?.intervalMs &&
      next.rateLimit?.burstAllowance === existing.rateLimit?.burstAllowance;
    if (unchanged) {
      throw new Error('no route changes');
    }

    const version = this.appendVersion(next, patch.effectiveFrom);
    this.routes.set(routeId, next);
    this.emitRouteChange({
      kind: 'updated',
      oldRoute: { ...existing },
      newRoute: { ...next },
      rateCardVersion: version.versionId,
    });
    return { route: { ...next }, version: { ...version } };
  }

  /**
   * Remove a route. The rate-card history is left untouched so past calls can
   * still be billed at the price that applied at the time.
   */
  deleteRoute(providerId: string, routeId: string): RegisteredRoute {
    const existing = this.routes.get(routeId);
    if (!existing || existing.providerId !== providerId) {
      throw new Error('route not found');
    }
    this.routes.delete(routeId);
    this.emitRouteChange({ kind: 'deleted', oldRoute: { ...existing }, newRoute: null });
    return { ...existing };
  }

  listRateCards(providerId: string): RateCardVersion[] {
    return [...this.rateCards.values()]
      .filter((version) => version.providerId === providerId)
      .map((version) => ({ ...version }))
      .sort((a, b) => a.routeId.localeCompare(b.routeId) || a.sequence - b.sequence);
  }

  /**
   * The version that prices a call metered at `atIso`: the latest version
   * whose effective time is already in the past. Later versions do not apply.
   */
  applicableVersion(routeId: string, atIso: string): RateCardVersion | null {
    const at = Date.parse(atIso);
    if (Number.isNaN(at)) return null;
    const match = this.versionsFor(routeId)
      .filter((version) => Date.parse(version.effectiveFrom) <= at)
      .sort((a, b) => a.sequence - b.sequence)
      .at(-1);
    return match ? { ...match } : null;
  }

  recordSettlement(input: RecordSettlementInput): ProviderSettlement {
    const settlement: ProviderSettlement = {
      settlementId: randomUUID(),
      providerId: input.providerId,
      agentId: input.agentId,
      originalReceiptId: input.originalReceiptId,
      refundId: input.refundId,
      routeId: input.routeId,
      receiptId: input.receiptId,
      method: input.method,
      pathPattern: input.pathPattern,
      unit: input.unit,
      quantity: input.quantity,
      priceStroops: input.priceStroops,
      amount: input.amount,
      rateCardVersion: input.rateCardVersion,
      rateCardEffectiveFrom: input.rateCardEffectiveFrom,
      status: input.status,
      meteredAt: input.meteredAt,
      channelId: input.channelId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
    };
    this.settlements.set(settlement.settlementId, settlement);
    return { ...settlement };
  }

  findSettlement(receiptId: string): ProviderSettlement | null {
    return [...this.settlements.values()].find((row) => row.receiptId === receiptId) ?? null;
  }

  findRefund(refundId: string): ProviderSettlement | null {
    return [...this.settlements.values()].find((row) => row.refundId === refundId) ?? null;
  }

  refundedAmount(receiptId: string): number {
    return [...this.settlements.values()].reduce(
      (total, row) => total + (row.originalReceiptId === receiptId ? Math.max(0, -row.amount) : 0),
      0,
    );
  }

  listSettlements(providerId: string): ProviderSettlement[] {
    return [...this.settlements.values()]
      .filter((settlement) => settlement.providerId === providerId)
      .map((settlement) => ({ ...settlement }))
      .sort((a, b) => b.meteredAt.localeCompare(a.meteredAt) || b.settlementId.localeCompare(a.settlementId));
  }

  revenue(providerId: string): ProviderRevenue {
    const rows = this.listSettlements(providerId);
    const sum = (status: SettlementStatus) =>
      rows.filter((row) => row.status === status).reduce((bucket, row) => bucket + row.amount, 0);
    return {
      settled: sum('settled'),
      unsettled: sum('unsettled'),
      inDispute: sum('in_dispute'),
    };
  }

  /**
   * Route precedence: most specific pattern wins, independent of
   * registration order (issue #1698).
   *
   * Specificity order, comparing `/`-separated segments left to right:
   *   1. at the first differing segment, a static segment beats one
   *      containing a wildcard (`/v1/chat` and `/v1/chat/[wildcard]` both beat
   *      `/v1/[wildcard]` and `/v1/[wildcard]/summary` for `/v1/chat/summary`);
   *   2. when all shared segments agree, the longer pattern wins;
   *   3. lexicographic pattern order as a final deterministic tie-break
   *      (two identical patterns cannot coexist — registration rejects them).
   */
  findRoute(providerId: string, method: string, requestPath: string): RegisteredRoute | null {
    const normalized = normalizeMethod(method);
    const matches = [...this.routes.values()].filter(
      (route) =>
        route.providerId === providerId &&
        route.method === normalized &&
        route.compiledPattern.test(requestPath),
    );
    matches.sort((a, b) => compareSpecificity(a.pathPattern, b.pathPattern));
    return matches[0] ?? null;
  }

  /**
   * Dry-run match: shows which route (and price) would apply to a request
   * without serving it. Backs the `POST .../routes/dry-run` endpoint.
   */
  dryRunRoute(
    providerId: string,
    method: string,
    requestPath: string,
    atIso: string = nowIso(),
  ): { route: RegisteredRoute; applicableVersion: RateCardVersion | null } | null {
    const route = this.findRoute(providerId, method, requestPath);
    if (!route) return null;
    return { route: { ...route }, applicableVersion: this.applicableVersion(route.routeId, atIso) };
  }

  private versionsFor(routeId: string): RateCardVersion[] {
    return [...this.rateCards.values()].filter((version) => version.routeId === routeId);
  }

  private appendVersion(route: RegisteredRoute, requestedEffectiveFrom?: string): RateCardVersion {
    const existing = this.versionsFor(route.routeId);
    const sequence = existing.reduce((max, version) => Math.max(max, version.sequence), 0) + 1;
    const previous = existing.find((version) => version.sequence === sequence - 1);
    let effectiveFrom = requestedEffectiveFrom ?? nowIso();
    const effectiveTime = Date.parse(effectiveFrom);
    if (Number.isNaN(effectiveTime)) {
      throw new Error('effectiveFrom must be a valid ISO date');
    }
    if (requestedEffectiveFrom && effectiveTime < Date.now()) {
      throw new Error('effectiveFrom cannot be in the past');
    }
    if (previous && effectiveTime <= Date.parse(previous.effectiveFrom)) {
      if (requestedEffectiveFrom) {
        throw new Error('effectiveFrom must be later than the previous rate-card version');
      }
      effectiveFrom = new Date(Date.parse(previous.effectiveFrom) + 1).toISOString();
    }
    const version: RateCardVersion = {
      versionId: randomUUID(),
      providerId: route.providerId,
      routeId: route.routeId,
      sequence,
      label: `v${sequence}`,
      priceStroops: route.priceStroops,
      freeUnits: route.freeUnits ?? 0,
      tiers: route.tiers?.map((tier) => ({ ...tier })),
      unit: route.unit,
      maxBillableUnits: route.maxBillableUnits,
      quantityExtractor: route.quantityExtractor,
      pathPattern: route.pathPattern,
      method: route.method,
      effectiveFrom,
      createdAt: nowIso(),
    };
    this.rateCards.set(version.versionId, version);
    return version;
  }
}

/**
 * Validate and normalise an agent-supplied paid-call path (#1950).
 *
 * Rules enforced:
 *  1. Must start with exactly one `/` — rejects absolute URLs (`https://…`),
 *     protocol-relative URLs (`//attacker.example/x`), empty strings, and
 *     bare paths without a leading slash.
 *  2. Must not contain `..` path traversal segments, including their
 *     percent-encoded forms (`%2e%2e`, `%2E%2E`, mixed case, etc.).
 *  3. The path is normalised with `URL.pathname` (removes redundant `.` and
 *     encoded characters) before the caller uses it.
 *
 * Returns the normalised path string on success. Throws a
 * `PaidCallRequestError` (400) on any violation so the caller never touches
 * the upstream with a path the provider did not register.
 *
 * @throws {Error} with message 'invalid paid-call path' on any violation.
 */
export function validatePaidCallPath(path: string): string {
  // ── Rule 1: must start with exactly one '/' ──────────────────────────
  // This rejects:
  //   - absolute URLs     ("https://evil.example/x")
  //   - protocol-relative ("//evil.example/x")
  //   - bare words        ("evil")
  //   - empty strings     ("")
  if (typeof path !== 'string' || !/^\/[^/]/.test(path) && path !== '/') {
    // Allow exactly "/" on its own, or "/something" that does not start with "//"
    // The regex above already covers both — but spell it out clearly:
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
      throw new Error('invalid paid-call path');
    }
  }

  // ── Rule 2: reject '..' traversal (raw and percent-encoded) ──────────
  // Decode percent-encoding once, then check for dot-dot segments.
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw new Error('invalid paid-call path');
  }
  // Check for '..' as a path segment in either the raw or decoded string.
  const hasDotDot = (s: string) => /(^|\/)\.\.($|\/)/.test(s);
  if (hasDotDot(path) || hasDotDot(decoded)) {
    throw new Error('invalid paid-call path');
  }

  // ── Normalise ─────────────────────────────────────────────────────────
  // Using URL.pathname normalises redundant '/./' segments, percent-encoding
  // oddities, etc. We use a fixed dummy base so only the path is parsed.
  let normalised: string;
  try {
    normalised = new URL(path, 'http://x').pathname;
  } catch {
    throw new Error('invalid paid-call path');
  }

  // After normalisation, re-apply rule 1 and rule 2 on the result.
  if (!normalised.startsWith('/') || normalised.startsWith('//')) {
    throw new Error('invalid paid-call path');
  }
  if (hasDotDot(normalised)) {
    throw new Error('invalid paid-call path');
  }

  return normalised;
}

/**
 * Sandbox rule (#1699): staging providers are testnet-only with separate
 * keys and data; they must never serve mainnet traffic. Production
 * providers require the mainnet runtime.
 *
 * Pure helper (no Stellar SDK dependency) so it can be unit-tested
 * anywhere; `V3GatewayService.processPaidCall` enforces it at admission.
 */
export type ProviderNetwork = 'mainnet' | 'testnet' | string | undefined;

export function assertNetworkForMode(mode: ProviderMode, network: ProviderNetwork): void {
  if (mode === 'production' && network !== 'mainnet') {
    throw new Error('production providers require mainnet runtime');
  }
  if (mode === 'staging' && network === 'mainnet') {
    throw new Error(
      'staging providers cannot serve mainnet traffic (staging_mainnet_forbidden): use testnet credentials and the test asset only',
    );
  }
}

// ---------------------------------------------------------------------------
// Route-pattern grammar (issue #1959) — implementation in route-pattern.ts
// ---------------------------------------------------------------------------
// compilePattern and RoutePattern are re-exported above.
// The store uses compilePattern internally and stores the result on each route.

/**
 * Order two path patterns by specificity (most specific first).
 * See `findRoute` for the documented precedence rules (#1698, #1959).
 *
 * Specificity order, comparing `/`-separated segments left to right:
 *   1. At the first differing segment, a static segment beats `*`, and `*`
 *      beats `**`.
 *   2. When all shared segments agree, the longer (more-segments) pattern wins.
 *   3. Lexicographic order as a deterministic final tie-break (two identical
 *      patterns cannot coexist — registration rejects them).
 */
function compareSpecificity(a: string, b: string): number {
  if (a === b) return 0;
  const segA = a.split('/');
  const segB = b.split('/');
  const shared = Math.min(segA.length, segB.length);
  for (let i = 0; i < shared; i += 1) {
    if (segA[i] === segB[i]) continue;
    const rankA = segRank(segA[i]);
    const rankB = segRank(segB[i]);
    if (rankA !== rankB) return rankA - rankB; // lower rank = more specific
    return segA[i] < segB[i] ? -1 : 1;
  }
  if (segA.length !== segB.length) return segB.length - segA.length;
  return a < b ? -1 : 1;
}

/** Lower is more specific: 0 = literal, 1 = single wildcard, 2 = globstar. */
function segRank(seg: string): number {
  if (seg === '**') return 2;
  if (seg === '*') return 1;
  return 0;
}
