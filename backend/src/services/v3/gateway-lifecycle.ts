import { Request, Response, NextFunction } from 'express';
import crypto, { randomUUID } from 'crypto';
import { z } from 'zod';
import { GATEWAY_PROTOCOL_HEADERS } from '@syncro/shared/gateway-protocol';
import { OverageError } from '../../../../packages/metering/src/errors';
import type { DegradedAdmissionController, DegradedAdmissionDecision } from '../../../../packages/metering/src/degraded-admission';
import type { RateLimiter } from '../../../../packages/metering/src/rate-limit';
import type { Meter, MeterReservation } from '../../../../packages/metering/src/meter';
import logger from '../../config/logger';
import {
  generatePaymentChallenge,
  generateX402PaymentChallenge,
  parsePaymentProof,
  parseX402PaymentSignature,
  serialiseX402PaymentResponse,
  verifyPaymentProof,
  verifyX402PaymentSignature,
  PaymentProof,
  X402SignedPaymentPayload,
} from './payment-challenge-service';
import { spendCapService } from './spend-cap-service';
import { unitEconomicsService } from './unit-economics-service';
import { AgentConsoleError, agentConsoleService } from '../../v3/agent-console-service';
import {
  MeteredRouteConfig,
  meteredRouteRegistry,
  extractQuantityAndCalculatePrice,
  ResponseExtractionContext,
  QuantityExtractor,
} from './metering-units';
import { meterUsageLedgerService } from '../usage/meter-usage-ledger';
import { receiptService } from '../../v3/receipt-runtime';
import type { ReceiptService } from '../../v3/receipt-service';
import type { ScopeEnforcer } from '../../v3/scope-enforcer';
import type { UpstreamCaller, UpstreamResult } from '../../v3/gateway-service';
import { assertNetworkForMode, type InMemoryProviderStore, type RecordSettlementInput } from '../../v3/provider-store';
import {
  baseUnitsToDecimalString,
  calculateChargeStroops,
  computeAssetAmount,
  extractMeasuredQuantity,
  roundBillableUnits,
  STELLAR_ASSET_DECIMALS,
} from '../../v3/pricing';
import {
  MeterDegradedError,
  MeterInsufficientFundsError,
  MeterRateLimitedError,
  PaidCallRequestError,
  type ProviderRegistration,
  type RateCardVersion,
  type RegisteredRoute,
  UpstreamUnavailableError,
} from '../../v3/types';
import { sendGatewayError } from '../../errors/gateway-error-response';

const DEFAULT_SETTLEMENT_ASSET = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';

const providerPaidCallSchema = z.object({
  providerId: z.string().uuid(),
  path: z.string().min(1),
  upstreamMethod: z.string().min(1).default('POST'),
  channelId: z.string().min(1),
  stateNonce: z.number().int().nonnegative(),
  exchangeRate: z.number().positive().optional().nullable(),
  body: z.unknown().optional(),
});

export interface GatewayLifecycleOptions {
  /** Enable dynamic provider-route mode (used by POST /api/v3/gateway/paid). */
  providerMode?: boolean;
  providerStore?: InMemoryProviderStore;
  scopeEnforcer?: ScopeEnforcer;
  receipts?: ReceiptService;
  upstreamCaller?: UpstreamCaller;
  meter?: Meter;
  degradedAdmission?: DegradedAdmissionController;
  rateLimiter?: RateLimiter;
  /** Optional payer Ed25519 public key PEM for strict x402 signature verification. */
  resolvePayerPublicKey?: (req: GatewayRequest) => string | undefined;
}

export interface UpstreamProvider {
  name: string;
  endpoint: string;
  forward: (req: Request, res: Response, body: any) => Promise<any>;
}

export interface ReservationRecord {
  reservationId: string;
  agentId: string;
  route: string;
  priceUpperBound: number;
  unitName?: string;
  reservationBound?: number;
  actualUnits?: number;
  actualPrice?: number;
  fallbackUsed?: boolean;
  reservedAt: number;
  status: 'reserved' | 'committed' | 'released';
}

export class MeterReservationTracker {
  private reservations = new Map<string, ReservationRecord>();

  /**
   * Track an in-flight reservation.
   *
   * `reservationId` is optional: when the durable ledger already minted an id
   * for this call, passing it keeps a single identity across the in-memory
   * tracker and `meter_usage_ledger`, so a crash is traceable from one side to
   * the other.
   */
  reserve(
    agentId: string,
    route: string,
    priceUpperBound: number,
    unitName: string = 'calls',
    reservationBound: number = 1,
    reservationId?: string,
  ): string {
    const id = reservationId ?? `res_${crypto.randomBytes(8).toString('hex')}`;
    this.reservations.set(id, {
      reservationId: id,
      agentId,
      route,
      priceUpperBound,
      unitName,
      reservationBound,
      reservedAt: Date.now(),
      status: 'reserved',
    });
    return id;
  }

  commit(
    reservationId: string,
    actualUsage: number,
    actualUnits?: number,
    fallbackUsed: boolean = false
  ): boolean {
    const res = this.reservations.get(reservationId);
    if (!res || res.status !== 'reserved') return false;
    res.status = 'committed';
    res.actualPrice = actualUsage;
    if (actualUnits !== undefined) res.actualUnits = actualUnits;
    res.fallbackUsed = fallbackUsed;
    this.reservations.set(reservationId, res);
    return true;
  }

  release(reservationId: string, reason: string): boolean {
    const res = this.reservations.get(reservationId);
    if (!res || res.status !== 'reserved') return false;
    res.status = 'released';
    this.reservations.set(reservationId, res);
    logger.info(`[MeterReservation] Released reservation ${reservationId}: ${reason}`);
    return true;
  }

  get(reservationId: string): ReservationRecord | null {
    return this.reservations.get(reservationId) || null;
  }

  getStrandedCount(): number {
    return Array.from(this.reservations.values()).filter((r) => r.status === 'reserved').length;
  }

  listOpenForAgent(agentId: string): ReservationRecord[] {
    return Array.from(this.reservations.values()).filter(
      (record) => record.status === 'reserved' && record.agentId === agentId,
    );
  }

  clear(): void {
    this.reservations.clear();
  }
}

export const meterReservationTracker = new MeterReservationTracker();

export interface RoutePlan {
  path: string;
  unitName: string;
  unitPrice: number;
  settlementAsset: string;
  reservationBound: number;
  priceUpperBound: number;
  actualPrice: number;
  requiredScope: string;
  providerId: string;
  extractor?: QuantityExtractor;
}

export interface ProviderRouteExecutionContext {
  provider: ProviderRegistration;
  route: RegisteredRoute;
  rateCard: RateCardVersion;
  admittedAt: string;
  upperBoundUnits: number;
  upperBoundStroops: number;
  amountDecimal: string;
  rateDecimal: string;
  method: string;
  path: string;
  body: unknown;
  query: Record<string, unknown>;
  channelId: string;
  stateNonce: number;
  exchangeRate: number | null;
}

export interface GatewayContext {
  identity?: {
    agentId: string;
    apiKey: string;
    scopes: string[];
  };
  routePlan?: RoutePlan;
  providerRoute?: ProviderRouteExecutionContext;
  paymentProof?: PaymentProof;
  x402Payment?: X402SignedPaymentPayload;
  reservationId?: string;
  providerReservation?: MeterReservation;
  degradedAdmission?: DegradedAdmissionDecision | null;
  receipt?: {
    receiptId: string;
    requestHash: string;
    cost: number;
    unitName?: string;
    units?: number;
    fallbackUsed?: boolean;
    issuedAt: string;
    providerSignature: string;
  };
}

export interface GatewayRequest extends Request {
  gatewayCtx?: GatewayContext;
}

export function createGatewayLifecycle(options: GatewayLifecycleOptions = {}) {
  const reservationTracker = meterReservationTracker;
  const receipts = options.receipts ?? receiptService;
  const isProviderMode = Boolean(options.providerMode && options.providerStore);

  function currentNetwork(): string {
    return `stellar:${process.env.STELLAR_NETWORK ?? 'testnet'}`;
  }

  return {
    // 1. Resolve Identity
    resolveIdentity: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      req.gatewayCtx = req.gatewayCtx || {};
      const authHeader = req.headers['authorization'] || req.headers['x-api-key'];
      const apiKey = typeof authHeader === 'string' ? authHeader.replace(/^Bearer\s+/i, '') : undefined;
      const agentIdHintHeader = req.headers[GATEWAY_PROTOCOL_HEADERS.AGENT_ID.toLowerCase()];
      const agentIdHint = typeof agentIdHintHeader === 'string' && agentIdHintHeader.trim().length > 0
        ? agentIdHintHeader.trim()
        : undefined;

      if (isProviderMode) {
        if (apiKey && agentIdHint && apiKey !== agentIdHint && `agent_${apiKey.slice(0, 10)}` !== agentIdHint) {
          return res.status(403).json({
            error: 'Forbidden',
            message: `${GATEWAY_PROTOCOL_HEADERS.AGENT_ID} does not match authenticated credential`,
          });
        }
        const resolvedAgentId = apiKey ?? agentIdHint;
        if (resolvedAgentId) {
          req.gatewayCtx.identity = {
            agentId: resolvedAgentId,
            apiKey: apiKey ?? '',
            scopes: [],
          };
        }
        return next();
      }

      if (!apiKey) {
        // Return 402 actionable challenge if unfunded / unauthenticated
        const routeId = req.path.split('/').filter(Boolean).pop() ?? 'proxy';
        const routeConfig = meteredRouteRegistry.getRouteConfig(`/api/v3/gateway/${routeId}`);
        const computed = computeAssetAmount(
          routeConfig.reservationBound,
          routeConfig.unitPrice,
          routeConfig.settlementAsset,
        );
        const contract = process.env.SOROBAN_CONTRACT_ADDRESS;
        if (!contract) {
          return res.status(503).json({
            error: 'Payment challenge unavailable',
            message: 'No payment contract is configured for this network',
          });
        }
        const { challenge, headerValue } = generatePaymentChallenge({
          settlementAsset: routeConfig.settlementAsset,
          amount: computed.decimalString,
          rate: String(routeConfig.unitPrice),
          contract,
          chain: currentNetwork(),
        }, (message) => receipts.signMessage(message));
        res.setHeader(GATEWAY_PROTOCOL_HEADERS.PAYMENT_REQUIRED, headerValue);
        return res.status(402).json({
          error: 'Payment required: unauthenticated or unfunded agent request',
          challenge,
        });
      }

      // Registered agents are admitted under the public identity they were granted.
      // Unregistered keys keep the previous short id so existing callers are unchanged.
      const registered = agentConsoleService.findAdmission(apiKey);
      req.gatewayCtx.identity = {
        agentId: registered || apiKey.startsWith('agent_')
          ? apiKey
          : `agent_${apiKey.slice(0, 10)}`,
        apiKey,
        scopes: registered?.scopeIds ?? ['llm:call', 'compute:run', 'storage:write'],
      };
      next();
    },

    // 2. Resolve Route and Price using Unit Definition (or provider rate card)
    resolveRouteAndPrice: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;

      if (isProviderMode) {
        const parsed = providerPaidCallSchema.safeParse(req.body);
        if (!parsed.success) {
          return res.status(400).json({ error: parsed.error.flatten() });
        }

        try {
          const providerStore = options.providerStore!;
          const provider = providerStore.getProvider(parsed.data.providerId);
          if (!provider) {
            throw new PaidCallRequestError('provider not found');
          }
          if (!provider.payoutVerified) {
            throw new PaidCallRequestError('provider payout address is not verified');
          }
          assertNetworkForMode(provider.mode, process.env.STELLAR_NETWORK);

          const route = providerStore.findRoute(
            parsed.data.providerId,
            parsed.data.upstreamMethod,
            parsed.data.path,
          );
          if (!route) {
            throw new PaidCallRequestError('route not registered for provider');
          }

          const admittedAt = new Date().toISOString();
          const rateCard = providerStore.applicableVersion(route.routeId, admittedAt);
          if (!rateCard) {
            throw new PaidCallRequestError('route has no applicable rate-card version');
          }

          const upperBoundUnits = rateCard.maxBillableUnits;
          const upperBoundStroops = calculateChargeStroops(rateCard.priceStroops, upperBoundUnits);
          const amountDecimal = baseUnitsToDecimalString(BigInt(upperBoundStroops), STELLAR_ASSET_DECIMALS);
          const rateDecimal = baseUnitsToDecimalString(BigInt(rateCard.priceStroops), STELLAR_ASSET_DECIMALS);

          ctx.providerRoute = {
            provider,
            route,
            rateCard,
            admittedAt,
            upperBoundUnits,
            upperBoundStroops,
            amountDecimal,
            rateDecimal,
            method: parsed.data.upstreamMethod,
            path: parsed.data.path,
            body: parsed.data.body,
            query: req.query as Record<string, unknown>,
            channelId: parsed.data.channelId,
            stateNonce: parsed.data.stateNonce,
            exchangeRate: parsed.data.exchangeRate ?? null,
          };

          ctx.routePlan = {
            path: route.scopeKey,
            unitName: rateCard.unit,
            unitPrice: Number(rateDecimal),
            settlementAsset: DEFAULT_SETTLEMENT_ASSET,
            reservationBound: upperBoundUnits,
            priceUpperBound: Number(amountDecimal),
            actualPrice: Number(amountDecimal),
            requiredScope: route.scopeKey,
            providerId: provider.providerId,
          };
          return next();
        } catch (error) {
          return sendGatewayError(res, error);
        }
      }

      const routeConfig = meteredRouteRegistry.getRouteConfig(req.originalUrl.split('?')[0]);
      const computed = computeAssetAmount(
        routeConfig.reservationBound,
        routeConfig.unitPrice,
        routeConfig.settlementAsset,
      );

      ctx.routePlan = {
        path: routeConfig.path,
        unitName: routeConfig.unitName,
        unitPrice: routeConfig.unitPrice,
        settlementAsset: routeConfig.settlementAsset,
        reservationBound: routeConfig.reservationBound,
        priceUpperBound: computed.decimalNumber,
        actualPrice: computed.decimalNumber, // initial upper bound estimate
        requiredScope: routeConfig.requiredScope,
        providerId: routeConfig.providerId,
        extractor: routeConfig.extractor,
      };
      next();
    },

    // 3. Check Scope
    checkScope: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;

      if (isProviderMode) {
        if (!ctx.identity?.agentId) {
          // Defer unauthenticated callers without PAYMENT-SIGNATURE so verifyPayment
          // can emit a signed 402 PAYMENT-REQUIRED challenge matching x402.
          const hasPaymentSig = Boolean(req.headers[GATEWAY_PROTOCOL_HEADERS.PAYMENT_SIGNATURE.toLowerCase()]);
          if (!hasPaymentSig) {
            return next();
          }
          return res.status(401).json({
            code: 'GATEWAY_KEY_MISSING',
            message: 'Gateway credentials are required.',
            action: 'provide_credentials',
            retryable: false,
          });
        }
        try {
          if (options.scopeEnforcer) {
            await options.scopeEnforcer.assertAllowed({
              agentId: ctx.identity.agentId,
              routeScope: ctx.providerRoute!.route.scopeKey,
            });
          }
          return next();
        } catch (error) {
          return sendGatewayError(res, error);
        }
      }

      const admission = agentConsoleService.findAdmission(ctx.identity!.agentId);
      if (admission) {
        if (admission.status === 'revoked') {
          return res.status(403).json({
            error: 'agent_revoked',
            message:
              'This agent was revoked. New paid calls are refused. Calls already in progress still finish.',
          });
        }
        if (!admission.scopeIds.includes(ctx.routePlan!.requiredScope)) {
          return res.status(403).json({
            error: `Missing required scope: ${ctx.routePlan!.requiredScope}`,
          });
        }
        return next();
      }

      const hasScope = ctx.identity?.scopes.includes(ctx.routePlan!.requiredScope);
      if (!hasScope) {
        return res.status(403).json({
          error: `Missing required scope: ${ctx.routePlan!.requiredScope}`,
        });
      }
      next();
    },

    // 4. Check Cap (On-chain spend cap admission + per-route burst rate limiting)
    checkCap: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;

      if (isProviderMode) {
        if (!ctx.identity?.agentId) {
          return next();
        }
        const rateDecision = options.rateLimiter?.consume(
          ctx.identity.agentId,
          ctx.providerRoute!.route.routeId,
        ) ?? { allowed: true, retryAfterMs: 0 };
        if (!rateDecision.allowed) {
          return sendGatewayError(
            res,
            new MeterRateLimitedError(ctx.providerRoute!.route.scopeKey, rateDecision.retryAfterMs),
          );
        }
        return next();
      }

      const capCheck = spendCapService.canTransact(
        ctx.identity!.agentId,
        ctx.routePlan!.priceUpperBound
      );

      if (!capCheck.canTransact) {
        return res.status(402).json({
          error: 'Spend cap admission failed',
          remainingAllowance: capCheck.remainingAllowance,
          requiredAmount: capCheck.requiredAmount,
          reason: capCheck.reason,
        });
      }
      // 4b. Principal aggregate: optional principal-wide daily limit across
      // all agents. Rejects with the distinct `principal_daily_cap_exceeded`
      // code when the principal total would be exceeded (#1701).
      try {
        agentConsoleService.checkPrincipalAdmission(
          ctx.identity!.agentId,
          ctx.routePlan!.priceUpperBound,
        );
      } catch (error) {
        if (error instanceof AgentConsoleError && error.code === 'principal_daily_cap_exceeded') {
          return res.status(error.status).json({ error: error.code, message: error.message });
        }
        throw error;
      }
      next();
    },

    // 5. Verify Payment Proof (supports x402 v2 PAYMENT-SIGNATURE and channel-state proof)
    verifyPayment: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;
      const paymentSignatureHeader = req.headers[GATEWAY_PROTOCOL_HEADERS.PAYMENT_SIGNATURE.toLowerCase()] as string | undefined;

      if (!paymentSignatureHeader) {
        if (isProviderMode) {
          const pr = ctx.providerRoute!;
          const { challenge, headerValue } = generateX402PaymentChallenge(
            {
              settlementAsset: ctx.routePlan!.settlementAsset,
              amount: pr.amountDecimal,
              network: currentNetwork(),
              payTo: pr.provider.payoutAddress,
              scheme: 'exact',
              maxTimeoutSeconds: 300,
              resource: {
                url: req.originalUrl || req.path,
                description: `Paid call to ${pr.route.scopeKey}`,
              },
            },
            (message) => receipts.signMessage(message),
          );
          res.setHeader(GATEWAY_PROTOCOL_HEADERS.PAYMENT_REQUIRED, headerValue);
          return res.status(402).json({
            code: 'GATEWAY_PAYMENT_REQUIRED',
            message: 'Valid payment authorization is required.',
            action: 'provide_payment',
            retryable: false,
            challenge,
          });
        }

        const contract = process.env.SOROBAN_CONTRACT_ADDRESS;
        if (!contract) {
          return res.status(503).json({
            error: 'Payment challenge unavailable',
            message: 'No payment contract is configured for this network',
          });
        }
        const computed = computeAssetAmount(
          ctx.routePlan!.reservationBound,
          ctx.routePlan!.unitPrice,
          ctx.routePlan!.settlementAsset,
        );
        const { challenge, headerValue } = generatePaymentChallenge({
          amount: computed.decimalString,
          settlementAsset: ctx.routePlan!.settlementAsset,
          rate: String(ctx.routePlan!.unitPrice),
          contract,
          chain: currentNetwork(),
        }, (message) => receipts.signMessage(message));
        res.setHeader(GATEWAY_PROTOCOL_HEADERS.PAYMENT_REQUIRED, headerValue);
        return res.status(402).json({
          error: 'Payment required: Please provide PAYMENT-SIGNATURE header with valid channel state proof',
          challenge,
        });
      }

      // Compute canonical request hash (METHOD + PATH + BODY) to enforce request binding
      const bodyStr = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
      const expectedRequestHash = crypto
        .createHash('sha256')
        .update(`${req.method.toUpperCase()}\0${req.path}\0${bodyStr}`)
        .digest('hex');

      // Prefer x402 v2 PAYMENT-SIGNATURE payload when sent by @syncro/sdk paidFetch
      const x402Payload = parseX402PaymentSignature(paymentSignatureHeader);
      if (x402Payload) {
        const expectedAmountDecimal = isProviderMode
          ? ctx.providerRoute!.amountDecimal
          : computeAssetAmount(
              ctx.routePlan!.reservationBound,
              ctx.routePlan!.unitPrice,
              ctx.routePlan!.settlementAsset,
            ).decimalString;
        const expectedPayTo = isProviderMode ? ctx.providerRoute!.provider.payoutAddress : undefined;
        const payerPublicKeyPem = options.resolvePayerPublicKey?.(req);
        const verification = verifyX402PaymentSignature(
          x402Payload,
          expectedAmountDecimal,
          ctx.routePlan!.settlementAsset,
          {
            expectedNetwork: currentNetwork(),
            expectedPayTo,
            payerPublicKeyPem,
          },
        );
        if (!verification.valid) {
          return res.status(402).json({
            code: 'GATEWAY_PAYMENT_REQUIRED',
            message: verification.error ?? 'Valid payment authorization is required.',
            action: 'provide_payment',
            retryable: false,
            error: verification.error,
            reasonCode: verification.code,
            details: verification.details,
          });
        }
        ctx.x402Payment = x402Payload;
        (ctx as any).verifiedRequestHash = expectedRequestHash;
        return next();
      }

      const proof = parsePaymentProof(paymentSignatureHeader);
      if (!proof) {
        return res.status(402).json({
          code: 'GATEWAY_PAYMENT_REQUIRED',
          message: 'Valid payment authorization is required.',
          action: 'provide_payment',
          retryable: false,
          error: 'Invalid payment proof structure in PAYMENT-SIGNATURE header',
        });
      }

      const verificationOptions = proof.requestHash ? { expectedRequestHash } : undefined;
      const expectedCost = isProviderMode
        ? ctx.providerRoute!.upperBoundStroops
        : ctx.routePlan!.priceUpperBound;
      const verification = verifyPaymentProof(proof, expectedCost, verificationOptions);
      if (!verification.valid) {
        return res.status(402).json({
          error: verification.error,
          code: verification.code,
          details: verification.details,
        });
      }

      ctx.paymentProof = proof;
      (ctx as any).verifiedRequestHash = expectedRequestHash;
      next();
    },

    // 6. Reserve at Meter (strictly AFTER admission passes!)
    //
    // The reservation is written durably before the upstream is called, so a
    // crash between here and commit leaves a record that the reconciliation
    // job can classify rather than an invisible hole.
    reserveMeter: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;

      if (isProviderMode) {
        const pr = ctx.providerRoute!;
        const agentId = ctx.identity!.agentId;
        const admission = options.degradedAdmission?.admit(
          pr.provider.providerId,
          pr.upperBoundStroops,
        ) ?? null;
        if (admission && !admission.admitted) {
          return sendGatewayError(
            res,
            new MeterDegradedError(
              admission.reason === 'fail_closed' ? 'fail_closed' : 'exposure_ceiling',
              pr.provider.providerId,
            ),
          );
        }
        ctx.degradedAdmission = admission;

        try {
          if (options.meter) {
            ctx.providerReservation = options.meter.reserve(
              agentId,
              pr.route.scopeKey,
              pr.upperBoundStroops,
            );
          }
        } catch (err) {
          options.degradedAdmission?.rollback(admission?.holdId ?? null);
          if (err instanceof OverageError) {
            return sendGatewayError(
              res,
              new MeterInsufficientFundsError(
                pr.route.scopeKey,
                err.available ?? 0,
                err.needed ?? pr.upperBoundStroops,
                err.limit ?? 0,
              ),
            );
          }
          return sendGatewayError(res, err);
        }
        return next();
      }

      const ledgerReservation = await meterUsageLedgerService.reserve({
        agentId: ctx.identity!.agentId,
        route: ctx.routePlan!.path,
        unitName: ctx.routePlan!.unitName,
        reservedUnits: ctx.routePlan!.reservationBound,
        reservedAmount: ctx.routePlan!.priceUpperBound,
        unitPrice: ctx.routePlan!.unitPrice,
      });

      // Fail closed: serving usage we cannot account for is the exact gap this
      // reconciliation exists to close, so refuse rather than create one.
      if (!ledgerReservation.persisted) {
        logger.error('[Gateway] Refusing request — meter reservation could not be persisted', {
          agentId: ctx.identity!.agentId,
          route: ctx.routePlan!.path,
        });
        return res.status(503).json({
          error: 'Metering unavailable — request not accepted',
          code: 'METER_RESERVATION_UNAVAILABLE',
        });
      }

      const reservationId = reservationTracker.reserve(
        ctx.identity!.agentId,
        ctx.routePlan!.path,
        ctx.routePlan!.priceUpperBound,
        ctx.routePlan!.unitName,
        ctx.routePlan!.reservationBound,
        ledgerReservation.reservationId,
      );
      ctx.reservationId = reservationId;

      // Handle client disconnect to guarantee reservation release
      req.on('close', () => {
        if (!res.writableEnded && ctx.reservationId) {
          const resRecord = reservationTracker.get(ctx.reservationId);
          if (resRecord && resRecord.status === 'reserved') {
            reservationTracker.release(ctx.reservationId, 'Client disconnected prematurely');
            // Persist the release too, otherwise this is indistinguishable from
            // a crash once the TTL elapses.
            meterUsageLedgerService
              .release(ctx.reservationId, 'Client disconnected prematurely')
              .catch((err) =>
                logger.error('[Gateway] Failed to persist reservation release on disconnect', {
                  reservationId: ctx.reservationId,
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
          }
        }
      });

      next();
    },

    // 7. Proxy Upstream & Commit Usage & Attach Receipt
    proxyAndCommit: (upstreamProvider?: UpstreamProvider) => {
      return async (req: GatewayRequest, res: Response, _next: NextFunction) => {
        const ctx = req.gatewayCtx!;

        if (isProviderMode) {
          const pr = ctx.providerRoute!;
          const agentId = ctx.identity!.agentId;
          const admission = ctx.degradedAdmission ?? null;
          const reservation = ctx.providerReservation;

          let upstream: UpstreamResult;
          try {
            if (!options.upstreamCaller) {
              throw new Error('upstreamCaller is not configured for provider mode');
            }
            upstream = await options.upstreamCaller.call({
              upstreamBaseUrl: pr.provider.upstreamBaseUrl,
              method: pr.method,
              path: pr.path,
              body: pr.body,
            });
          } catch {
            if (reservation && options.meter) {
              options.meter.release(reservation.id);
            }
            options.degradedAdmission?.rollback(admission?.holdId ?? null);
            return sendGatewayError(res, new UpstreamUnavailableError());
          }

          try {
            const measuredQuantity = extractMeasuredQuantity(pr.rateCard.quantityExtractor, upstream.body);
            const actualUnits = roundBillableUnits(measuredQuantity);
            if (actualUnits > pr.upperBoundUnits) {
              if (reservation && options.meter) {
                options.meter.commit(reservation.id, pr.upperBoundStroops);
              }
              return sendGatewayError(
                res,
                new PaidCallRequestError('measured usage exceeded the route admission maximum'),
              );
            }
            const amount = calculateChargeStroops(pr.rateCard.priceStroops, actualUnits);
            if (reservation && options.meter) {
              options.meter.commit(reservation.id, amount);
            }

            const receipt = await receipts.issueReceipt({
              receiptId: randomUUID(),
              route: pr.route.scopeKey,
              unit: pr.rateCard.unit,
              quantity: actualUnits,
              amount,
              rateCardVersion: pr.rateCard.versionId,
              exchangeRate: pr.exchangeRate,
              channelId: pr.channelId,
              stateNonce: pr.stateNonce,
              requestMethod: pr.method,
              requestPath: pr.path,
              requestQuery: pr.query,
            });

            const settlement: RecordSettlementInput = {
              providerId: pr.provider.providerId,
              routeId: pr.route.routeId,
              receiptId: receipt.receiptId,
              method: pr.route.method,
              pathPattern: pr.route.pathPattern,
              unit: pr.rateCard.unit,
              quantity: actualUnits,
              priceStroops: pr.rateCard.priceStroops,
              amount,
              rateCardVersion: pr.rateCard.versionId,
              rateCardEffectiveFrom: pr.rateCard.effectiveFrom,
              status: 'unsettled',
              meteredAt: pr.admittedAt,
              channelId: pr.channelId,
            };
            options.providerStore!.recordSettlement(settlement);

            if (admission?.holdId && options.degradedAdmission) {
              options.degradedAdmission.settle(admission.holdId, {
                id: receipt.receiptId,
                providerId: pr.provider.providerId,
                principal: agentId,
                route: pr.route.scopeKey,
                reservationId: reservation?.id ?? receipt.receiptId,
                receiptId: receipt.receiptId,
                units: actualUnits,
                amount,
                meteredAt: pr.admittedAt,
              });
            }

            // Standard x402 settlement receipt header
            res.setHeader(
              GATEWAY_PROTOCOL_HEADERS.PAYMENT_RESPONSE,
              serialiseX402PaymentResponse({
                success: true,
                transaction: receipt.receiptId,
                network: currentNetwork(),
              }),
            );

            // Syncro extension headers (inline receipt + retrievable URL + degraded flag)
            const receiptUrl = `/api/v3/receipts/${receipt.receiptId}`;
            if (receipts.headerFitsInline(receipt)) {
              res.setHeader(GATEWAY_PROTOCOL_HEADERS.INLINE_RECEIPT, receipts.encodeHeaderValue(receipt));
            }
            res.setHeader(GATEWAY_PROTOCOL_HEADERS.RECEIPT_URL, receiptUrl);

            const isDegraded = Boolean(reservation?.degraded || admission?.degraded);
            if (isDegraded) {
              res.setHeader(GATEWAY_PROTOCOL_HEADERS.METER_DEGRADED, '1');
            }

            return res.status(upstream.status).json(upstream.body);
          } catch (error) {
            return sendGatewayError(res, error);
          }
        }

        const reservationId = ctx.reservationId!;
        const startTime = Date.now();
        let streamDropped = false;

        const onClose = () => {
          if (!res.writableEnded) {
            streamDropped = true;
          }
        };
        req.on('close', onClose);

        try {
          // Re-verify binding before proxying to ensure intermediary did not alter request body/path
          const bodyStr = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
          const postVerificationHash = crypto
            .createHash('sha256')
            .update(`${req.method.toUpperCase()}\0${req.path}\0${bodyStr}`)
            .digest('hex');

          const verifiedHash = (ctx as any).verifiedRequestHash;
          if (verifiedHash && postVerificationHash !== verifiedHash) {
            reservationTracker.release(reservationId, 'Proxy integrity check failed: Request altered after proof verification');
            await meterUsageLedgerService.release(
              reservationId,
              'Proxy integrity check failed: Request altered after proof verification',
            );
            return res.status(400).json({
              error: 'Proxy integrity violation: Request body or path was altered after payment proof verification',
            });
          }

          let upstreamResult: any;

          if (upstreamProvider) {
            upstreamResult = await upstreamProvider.forward(req, res, req.body);
          } else {
            // Default simulated upstream call
            if (req.body?.simulateUpstreamError) {
              throw new Error('Upstream provider error simulated');
            }
            if (req.body?.simulateDroppedStream) {
              streamDropped = true;
            }
            upstreamResult = {
              status: 'success',
              data: {
                response: 'Hello from Upstream Agent API',
                usage: req.body?.usage || { total_tokens: 85 },
                tokens: req.body?.tokens,
              },
            };
          }

          // Extract unit quantity from upstream response / stream chunks
          const extractionCtx: ResponseExtractionContext = {
            headers: req.headers,
            body: upstreamResult,
            streamChunks: req.body?.streamChunks || (streamDropped ? ['data: partial stream chunk'] : undefined),
            streamEnded: !streamDropped && req.body?.streamEnded !== false,
            durationMs: Date.now() - startTime,
          };

          if (req.body?.simulateExtractionFailure) {
            extractionCtx.body = {}; // strip usage to force extraction failure
          }

          const routeConfig: MeteredRouteConfig = {
            path: ctx.routePlan!.path,
            unitName: ctx.routePlan!.unitName,
            unitPrice: ctx.routePlan!.unitPrice,
            settlementAsset: ctx.routePlan!.settlementAsset,
            reservationBound: ctx.routePlan!.reservationBound,
            requiredScope: ctx.routePlan!.requiredScope,
            providerId: ctx.routePlan!.providerId,
            extractor: ctx.routePlan!.extractor,
          };

          const extractionResult = await extractQuantityAndCalculatePrice(
            routeConfig,
            extractionCtx,
            streamDropped
          );

          const actualUsage = extractionResult.actualPrice;
          const actualUnits = extractionResult.quantity;
          const fallbackUsed = !extractionResult.extractedSuccessfully;

          // Commit actual usage
          reservationTracker.commit(reservationId, actualUsage, actualUnits, fallbackUsed);
          spendCapService.consumeLocal(ctx.identity!.agentId, actualUsage);
          agentConsoleService.recordPresentedSpend(ctx.identity!.agentId, actualUsage);

          // Record the usage durably. If the meter is degraded or this write
          // fails, the usage is queued in degraded_usage_log and replayed by
          // the daily reconciliation job — it is never silently dropped.
          const ledgerCommit = await meterUsageLedgerService.commit({
            reservationId,
            actualUnits,
            actualAmount: actualUsage,
            fallbackUsed,
            unitPrice: ctx.routePlan!.unitPrice,
          });
          if (!ledgerCommit.metered && !ledgerCommit.queuedForReplay) {
            logger.error('[Gateway] Served usage could not be recorded for reconciliation', {
              reservationId,
              agentId: ctx.identity!.agentId,
              amount: actualUsage,
            });
          }

          // Generate Receipt with unit metadata
          const requestHash = postVerificationHash;
          const receipt = {
            receiptId: `rcpt_${crypto.randomBytes(8).toString('hex')}`,
            requestHash,
            cost: actualUsage,
            unitName: ctx.routePlan!.unitName,
            units: actualUnits,
            fallbackUsed,
            issuedAt: new Date().toISOString(),
            providerSignature: `sig_prov_${crypto.randomBytes(16).toString('hex')}`,
          };
          ctx.receipt = receipt;

          res.setHeader(
            GATEWAY_PROTOCOL_HEADERS.PAYMENT_RESPONSE,
            serialiseX402PaymentResponse({
              success: true,
              transaction: receipt.receiptId,
              network: currentNetwork(),
            }),
          );
          return res.status(200).json({
            ...upstreamResult,
            receipt,
          });
        } catch (err: any) {
          // Guarantee reservation is released on ANY error/exception path!
          const releaseReason = `Upstream call failed: ${err.message}`;
          reservationTracker.release(reservationId, releaseReason);
          await meterUsageLedgerService.release(reservationId, releaseReason);
          return res.status(502).json({
            error: `Upstream gateway error: ${err.message}`,
            reservationReleased: true,
          });
        } finally {
          req.removeListener('close', onClose);
        }
      };
    },
  };
}
