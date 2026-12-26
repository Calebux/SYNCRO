import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import logger from '../../config/logger';
import {
  generatePaymentChallenge,
  parsePaymentProof,
  verifyPaymentProof,
  PaymentProof,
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
import {
  DEFAULT_TOP_UP_DEADLINE_MS,
  STREAM_CONTENT_TYPE,
  StreamReservationMeter,
  createStreamUnitCounter,
  encodeChunkFrame,
  encodeStreamFrame,
  streamTopUpBroker,
  type StreamFrame,
} from './stream-reservation';

export interface UpstreamProvider {
  name: string;
  endpoint: string;
  forward: (req: Request, res: Response, body: any) => Promise<any>;
  /**
   * Streaming surface (reservation cutoff follow-up to #1446): when present,
   * the gateway consumes this async iterable instead of buffering `forward`'s
   * result, metering units chunk by chunk against the reservation.
   */
  openStream?: (req: Request, body: any) => AsyncIterable<string | Buffer | Record<string, unknown>>;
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

  /**
   * Apply an accepted mid-stream top-up: grow the unit bound and the priced
   * upper bound while the reservation is still held. Returns false when there
   * is no held reservation under that id (already settled, or never minted).
   */
  extend(reservationId: string, additionalUnits: number, additionalPrice: number): boolean {
    const res = this.reservations.get(reservationId);
    if (!res || res.status !== 'reserved') return false;
    res.reservationBound = (res.reservationBound ?? 0) + additionalUnits;
    res.priceUpperBound += additionalPrice;
    this.reservations.set(reservationId, res);
    logger.info(
      `[MeterReservation] Extended reservation ${reservationId} by ${additionalUnits} units`,
    );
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
  /** Streaming-only knobs: per-chunk unit counter and top-up policy. */
  streamUnitCounter?: (chunk: unknown) => number;
  topUpUnits?: number;
  topUpDeadlineMs?: number;
  topUpThresholdUnits?: number;
}

export interface GatewayContext {
  identity?: {
    agentId: string;
    apiKey: string;
    scopes: string[];
  };
  routePlan?: RoutePlan;
  paymentProof?: PaymentProof;
  reservationId?: string;
  principalReservationId?: string;
  receipt?: {
    receiptId: string;
    requestHash: string;
    cost: number;
    unitName?: string;
    units?: number;
    fallbackUsed?: boolean;
    issuedAt: string;
    providerSignature: string;
    /** Streaming receipts only: whether the meter ended the response early. */
    streamTerminated?: boolean;
    /** Why the meter ended the stream; absent when it ran to completion. */
    terminationReason?: string;
  };
}

export interface GatewayRequest extends Request {
  gatewayCtx?: GatewayContext;
}

/**
 * Resolve the chunk source for a streaming paid response, if this call is a
 * stream at all. Providers expose `openStream`; the simulated path opts in
 * with `stream: true` (plus `streamChunks`), which is how tests and local
 * sandboxes exercise the cutoff without standing up a real upstream.
 */
function resolveStreamSource(
  req: GatewayRequest,
  upstreamProvider?: UpstreamProvider,
): AsyncIterable<unknown> | null {
  const open = upstreamProvider?.openStream;
  if (typeof open === 'function') return open(req, req.body);
  const body = req.body as { stream?: unknown; streamChunks?: unknown[] } | undefined;
  if (body && body.stream === true) {
    const chunks = Array.isArray(body.streamChunks) ? body.streamChunks : [];
    return (async function* generateStream() {
      for (const chunk of chunks) yield chunk;
    })();
  }
  return null;
}

interface MeteredStreamDelivery {
  req: GatewayRequest;
  res: Response;
  ctx: GatewayContext;
  reservationTracker: MeterReservationTracker;
  routePlan: RoutePlan;
  reservationId: string;
  requestHash: string;
  source: AsyncIterable<unknown>;
  /** Reactive flag set by the client-disconnect listener. */
  isStreamDropped: () => boolean;
}

/**
 * Forward a paid response chunk by chunk under a finite reservation.
 *
 * Every chunk is metered before it is written: the reservation must cover it,
 * or the gateway asks the client for more state first. A top-up that arrives
 * grows the hold and the held chunk goes out; one that does not (declined,
 * rejected by admission, or past the deadline) terminates the stream cleanly
 * — terminator frame, exact settlement of the units actually delivered, and a
 * normal end of the response rather than a broken connection.
 */
async function deliverMeteredStream(delivery: MeteredStreamDelivery): Promise<void> {
  const {
    res,
    ctx,
    reservationTracker,
    routePlan,
    reservationId,
    requestHash,
    source,
    isStreamDropped,
  } = delivery;
  const agentId = ctx.identity!.agentId;

  res.status(200);
  res.setHeader('content-type', STREAM_CONTENT_TYPE);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-syncro-reservation-id', reservationId);
  res.setHeader('x-syncro-stream-metered', '1');
  res.flushHeaders?.();

  const writeFrame = (frame: StreamFrame): void => {
    res.write(encodeStreamFrame(frame));
  };

  const meter = new StreamReservationMeter({
    reservationId,
    unitName: routePlan.unitName,
    unitPrice: routePlan.unitPrice,
    reservationBound: routePlan.reservationBound,
    settlementAsset: routePlan.settlementAsset,
    streamUnitCounter: routePlan.streamUnitCounter,
    topUpUnits: routePlan.topUpUnits,
    topUpDeadlineMs: routePlan.topUpDeadlineMs,
    topUpThresholdUnits: routePlan.topUpThresholdUnits,
  });
  const countUnits = createStreamUnitCounter(routePlan);

  let terminationReason:
    | 'reservation_exhausted'
    | 'client_disconnected'
    | 'upstream_error'
    | null = null;

  const settleExactlyDelivered = (): {
    units: number;
    amount: number;
  } => {
    const settlement = meter.settlement();
    meter.terminate();

    const committed = reservationTracker.commit(
      reservationId,
      settlement.amount,
      settlement.units,
      settlement.fallbackUsed,
    );
    if (!committed) {
      // The disconnect listener can beat us to the tracker; the durable commit
      // below still queues the served units for reconciliation, never drops.
      logger.warn('[Gateway] Stream settlement found no held tracker reservation', {
        reservationId,
      });
    }
    spendCapService.consumeLocal(agentId, settlement.amount);
    agentConsoleService.recordPresentedSpend(agentId, settlement.amount);
    return { units: settlement.units, amount: settlement.amount };
  };

  try {
    for await (const chunk of source) {
      if (isStreamDropped()) {
        terminationReason = 'client_disconnected';
        break;
      }

      const chunkUnits = countUnits(chunk);
      let plan = meter.planChunk(chunkUnits);

      while (plan.action === 'forward_then_top_up' || plan.action === 'hold_for_top_up') {
        if (plan.action === 'forward_then_top_up') {
          writeFrame(encodeChunkFrame(chunk));
          meter.commitChunk(chunkUnits);
        }
        const topUp = plan.topUp!;
        writeFrame(topUp);
        const grant = await streamTopUpBroker.publish({
          topUpId: topUp.topUpId,
          reservationId,
          agentId,
          unitName: routePlan.unitName,
          additionalUnits: topUp.additionalUnits,
          additionalAmount: topUp.additionalAmount,
          settlementAsset: routePlan.settlementAsset,
          deadlineMs: routePlan.topUpDeadlineMs ?? DEFAULT_TOP_UP_DEADLINE_MS,
          requestedAtEpochMs: Date.now(),
        });
        if (!grant) {
          // No fresh state arrived in time: stop serving value the hold does
          // not cover, and bill exactly what already went out.
          terminationReason = 'reservation_exhausted';
          break;
        }
        meter.applyTopUp(grant.additionalUnits);
        // Re-plan the held chunk against the extended hold before deciding
        // again — it may now fit, or still need a further top-up.
        plan = meter.planChunk(chunkUnits);
      }

      if (terminationReason) break;

      if (plan.action === 'forward') {
        writeFrame(encodeChunkFrame(chunk));
        meter.commitChunk(chunkUnits);
      } else if (plan.action === 'terminate') {
        terminationReason = 'reservation_exhausted';
        break;
      }
    }
  } catch (err: any) {
    logger.error('[Gateway] Metered stream failed mid-response', {
      reservationId,
      error: err instanceof Error ? err.message : String(err),
    });
    terminationReason = 'upstream_error';
    if (meter.currentDeliveredUnits === 0) {
      // Nothing was served: release the whole hold, exactly like a failed
      // buffered call.
      const releaseReason = `Stream upstream failed: ${err?.message ?? 'unknown error'}`;
      reservationTracker.release(reservationId, releaseReason);
      await meterUsageLedgerService.release(reservationId, releaseReason);
      writeFrame({
        type: 'terminated',
        reservationId,
        unitName: routePlan.unitName,
        reason: 'upstream_error',
        deliveredUnits: 0,
        chargedUnits: 0,
        chargedAmount: 0,
        receipt: null,
      });
      res.end();
      return;
    }
  }

  const settled = settleExactlyDelivered();

  const ledgerCommit = await meterUsageLedgerService.commit({
    reservationId,
    actualUnits: settled.units,
    actualAmount: settled.amount,
    fallbackUsed: false,
    unitPrice: routePlan.unitPrice,
  });
  if (!ledgerCommit.metered && !ledgerCommit.queuedForReplay) {
    logger.error('[Gateway] Served stream usage could not be recorded for reconciliation', {
      reservationId,
      agentId,
      amount: settled.amount,
    });
  }

  const receipt = {
    receiptId: `rcpt_${crypto.randomBytes(8).toString('hex')}`,
    requestHash,
    cost: settled.amount,
    unitName: routePlan.unitName,
    units: settled.units,
    fallbackUsed: false,
    issuedAt: new Date().toISOString(),
    providerSignature: `sig_prov_${crypto.randomBytes(16).toString('hex')}`,
    streamTerminated: terminationReason !== null,
    ...(terminationReason ? { terminationReason } : {}),
  };
  ctx.receipt = receipt;

  const finalFrame: StreamFrame = terminationReason
    ? {
        type: 'terminated',
        reservationId,
        unitName: routePlan.unitName,
        reason: terminationReason,
        deliveredUnits: meter.currentDeliveredUnits,
        chargedUnits: settled.units,
        chargedAmount: settled.amount,
        receipt,
      }
    : {
        type: 'completed',
        reservationId,
        unitName: routePlan.unitName,
        deliveredUnits: settled.units,
        chargedUnits: settled.units,
        chargedAmount: settled.amount,
        receipt,
      };
  writeFrame(finalFrame);
  res.end();
}

export function createGatewayLifecycle() {
  const reservationTracker = meterReservationTracker;

  return {
    // 1. Resolve Identity
    resolveIdentity: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      req.gatewayCtx = req.gatewayCtx || {};
      const authHeader = req.headers['authorization'] || req.headers['x-api-key'];
      const apiKey = typeof authHeader === 'string' ? authHeader.replace(/^Bearer\s+/i, '') : undefined;

      if (!apiKey) {
        // Return 402 actionable challenge if unfunded / unauthenticated
        const routeId = req.path.split('/').filter(Boolean).pop() ?? 'proxy';
        const routeConfig = meteredRouteRegistry.getRouteConfig(`/api/v3/gateway/${routeId}`);
        const amount = Math.round(routeConfig.reservationBound * routeConfig.unitPrice * 100) / 100;
        const contract = process.env.SOROBAN_CONTRACT_ADDRESS;
        if (!contract) {
          return res.status(503).json({
            error: 'Payment challenge unavailable',
            message: 'No payment contract is configured for this network',
          });
        }
        const { challenge, headerValue } = generatePaymentChallenge({
          settlementAsset: routeConfig.settlementAsset,
          amount: String(amount),
          rate: String(routeConfig.unitPrice),
          contract,
          chain: `stellar:${process.env.STELLAR_NETWORK ?? 'testnet'}`,
        }, (message) => receiptService.signMessage(message));
        res.setHeader('PAYMENT-REQUIRED', headerValue);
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

    // 2. Resolve Route and Price using Unit Definition
    resolveRouteAndPrice: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;
      const routeConfig = meteredRouteRegistry.getRouteConfig(req.originalUrl.split('?')[0]);
      const priceUpperBound = Math.round(routeConfig.reservationBound * routeConfig.unitPrice * 100) / 100;

      ctx.routePlan = {
        path: routeConfig.path,
        unitName: routeConfig.unitName,
        unitPrice: routeConfig.unitPrice,
        settlementAsset: routeConfig.settlementAsset,
        reservationBound: routeConfig.reservationBound,
        priceUpperBound,
        actualPrice: priceUpperBound, // initial upper bound estimate
        requiredScope: routeConfig.requiredScope,
        providerId: routeConfig.providerId,
        extractor: routeConfig.extractor,
        streamUnitCounter: routeConfig.streamUnitCounter,
        topUpUnits: routeConfig.topUpUnits,
        topUpDeadlineMs: routeConfig.topUpDeadlineMs,
        topUpThresholdUnits: routeConfig.topUpThresholdUnits,
      };
      next();
    },

    // 3. Check Scope
    checkScope: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;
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

    // 4. Check Cap (On-chain spend cap admission)
    checkCap: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;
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

    // 5. Verify Payment Proof (if header supplied, or challenge if missing)
    verifyPayment: async (req: GatewayRequest, res: Response, next: NextFunction) => {
      const ctx = req.gatewayCtx!;
      const paymentSignatureHeader = req.headers['payment-signature'] as string;

      if (!paymentSignatureHeader) {
        const contract = process.env.SOROBAN_CONTRACT_ADDRESS;
        if (!contract) {
          return res.status(503).json({
            error: 'Payment challenge unavailable',
            message: 'No payment contract is configured for this network',
          });
        }
        const { challenge, headerValue } = generatePaymentChallenge({
          amount: String(ctx.routePlan!.priceUpperBound),
          settlementAsset: ctx.routePlan!.settlementAsset,
          rate: String(ctx.routePlan!.unitPrice),
          contract,
          chain: `stellar:${process.env.STELLAR_NETWORK ?? 'testnet'}`,
        }, (message) => receiptService.signMessage(message));
        res.setHeader('PAYMENT-REQUIRED', headerValue);
        return res.status(402).json({
          error: 'Payment required: Please provide PAYMENT-SIGNATURE header with valid channel state proof',
          challenge,
        });
      }

      const proof = parsePaymentProof(paymentSignatureHeader);
      if (!proof) {
        return res.status(402).json({
          error: 'Invalid payment proof structure in PAYMENT-SIGNATURE header',
        });
      }

      // Compute canonical request hash (METHOD + PATH + BODY) to enforce request binding
      const bodyStr = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
      const expectedRequestHash = crypto
        .createHash('sha256')
        .update(`${req.method.toUpperCase()}\0${req.path}\0${bodyStr}`)
        .digest('hex');

      const verificationOptions = proof.requestHash ? { expectedRequestHash } : undefined;
      const verification = verifyPaymentProof(proof, ctx.routePlan!.priceUpperBound, verificationOptions);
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

      try {
ctx.principalReservationId = (await agentConsoleService.reservePrincipalAdmission(
  ctx.identity!.agentId,
  ctx.routePlan!.priceUpperBound,
)) ?? undefined;} catch (error) {
        await meterUsageLedgerService.release(
          ledgerReservation.reservationId,
          'Principal daily cap admission failed',
        );
        if (error instanceof AgentConsoleError) {
          return res.status(error.status).json({
            error: error.code,
            message: error.message,
          });
        }
        throw error;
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
            if (ctx.principalReservationId) {
              void agentConsoleService
  .releasePrincipalAdmission(ctx.principalReservationId)
  .catch((error) => {
    logger.error('[Gateway] Failed to release principal reservation after disconnect', error);
  });
              ctx.principalReservationId = undefined;
            }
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
      return async (req: GatewayRequest, res: Response, next: NextFunction) => {
        const ctx = req.gatewayCtx!;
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
            if (ctx.principalReservationId) {
              await agentConsoleService.releasePrincipalAdmission(ctx.principalReservationId);
              ctx.principalReservationId = undefined;
            }
            await meterUsageLedgerService.release(
              reservationId,
              'Proxy integrity check failed: Request altered after proof verification',
            );
            return res.status(400).json({
              error: 'Proxy integrity violation: Request body or path was altered after payment proof verification',
            });
          }

          let upstreamResult: any;

          const streamSource = resolveStreamSource(req, upstreamProvider);
          if (streamSource) {
            // Streaming paid response: meter chunk by chunk against the
            // reservation, cut off (or extend) before the hold runs out.
            await deliverMeteredStream({
              req,
              res,
              ctx,
              reservationTracker,
              routePlan: ctx.routePlan!,
              reservationId,
              requestHash: postVerificationHash,
              source: streamSource,
              isStreamDropped: () => streamDropped,
            });
            return;
          }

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
          await agentConsoleService.recordPresentedSpend(
            ctx.identity!.agentId,
            actualUsage,
            ctx.principalReservationId,
          );
          ctx.principalReservationId = undefined;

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

          res.setHeader('PAYMENT-RESPONSE', Buffer.from(JSON.stringify(receipt)).toString('base64'));
          return res.status(200).json({
            ...upstreamResult,
            receipt,
          });
        } catch (err: any) {
          // Guarantee reservation is released on ANY error/exception path!
          const releaseReason = `Upstream call failed: ${err.message}`;
          reservationTracker.release(reservationId, releaseReason);
          if (ctx.principalReservationId) {
            await agentConsoleService.releasePrincipalAdmission(ctx.principalReservationId);
            ctx.principalReservationId = undefined;
          }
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
