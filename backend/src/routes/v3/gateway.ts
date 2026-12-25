import { Router, Request, Response, NextFunction } from 'express';
import { Keypair } from '@stellar/stellar-sdk';
import { z } from 'zod';
import {
  createGatewayLifecycle,
  GatewayRequest,
  meterReservationTracker,
  UpstreamProvider,
} from '../../services/v3/gateway-lifecycle';
import {
  NonceStore,
  PROOF_FRESHNESS_WINDOW_MS,
  generatePaymentChallenge,
  parsePaymentProof,
  verifyPaymentProof,
} from '../../services/v3/payment-challenge-service';
import { spendCapService } from '../../services/v3/spend-cap-service';
import { unitEconomicsService } from '../../services/v3/unit-economics-service';
import { streamTopUpBroker } from '../../services/v3/stream-reservation';
import { meterUsageLedgerService } from '../../services/usage/meter-usage-ledger';
import {
  AgentConsoleError,
  agentConsoleService,
} from '../../v3/agent-console-service';
import { optionalAuthenticate, AuthenticatedRequest, UserRole } from '../../middleware/auth';
import { meteredRouteRegistry } from '../../services/v3/metering-units';
import { receiptService } from '../../v3/receipt-runtime';

/**
 * Minimal view of the provider registry needed to authorize the unit-economics
 * endpoint (#1619). Only the ownership key — the provider's Stellar payout
 * address — crosses this boundary.
 */
export interface ProviderDirectory {
  payoutAddressOf(providerId: string): string | null;
}

export interface V3GatewayRouterDeps {
  /**
   * Resolves a provider's payout address. Defaults to the in-process v3
   * provider registry, loaded lazily so this router's import graph stays free
   * of the heavier lifecycle module.
   */
  providers?: ProviderDirectory;
}

/**
 * Challenge shape the owning provider must sign to read its economics:
 * `syncro-provider-economics:<providerId>:<issuedAtMs>:<nonce>`. The timestamp
 * bounds how long a captured signature is useful and the nonce makes each
 * challenge single-use, so a leaked header pair cannot be replayed (#1976).
 */
const ECONOMICS_CHALLENGE_PREFIX = 'syncro-provider-economics:';

/**
 * Single-use ledger for economics challenges. A nonce is recorded only after
 * its signature verifies, so the same signed challenge can never authorize a
 * second read (#1976). Exported so tests can reset the process-wide state.
 */
export const economicsChallengeNonceStore = new NonceStore();

/**
 * `targetPrice` must be a single, finite, positive number. `Number(x)` alone
 * accepts `NaN`/`Infinity`/arrays, so validate the raw query value instead of
 * coercing first (#1619).
 */
const targetPriceSchema = z.union([z.string(), z.number()]).pipe(
  z.coerce
    .number({ invalid_type_error: 'targetPrice must be a positive number' })
    .finite()
    .positive(),
);

function defaultProviderDirectory(): ProviderDirectory {
  // Lazy require keeps the v3 lifecycle module out of this router's imports
  // until the endpoint that needs it is actually called.
  const load = (): ProviderDirectory => {
    // This file is routes/v3/gateway.ts; the registry lives one level up in
    // routes/v3-gateway.ts (#1977 — `./v3-gateway` resolved to routes/v3/v3-gateway).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { v3GatewayService } = require('../v3-gateway') as {
      v3GatewayService: { readProvider(providerId: string): { payoutAddress: string } };
    };
    return {
      payoutAddressOf(providerId: string): string | null {
        try {
          return v3GatewayService.readProvider(providerId).payoutAddress;
        } catch {
          return null;
        }
      },
    };
  };

  let cached: ProviderDirectory | null = null;
  return {
    payoutAddressOf(providerId: string): string | null {
      cached ??= load();
      return cached.payoutAddressOf(providerId);
    },
  };
}

const OPERATOR_ROLES: UserRole[] = ['owner', 'operator', 'admin'];

/**
 * Authorize a read of a provider's economics: either an authenticated
 * operator/owner/admin, or a caller that proves control of the provider's
 * payout address by signing the challenge for that provider. Anything else is
 * rejected, so unauthenticated and cross-provider reads cannot leak margins.
 */
function makeEconomicsAuthorizer(providers: ProviderDirectory) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const providerId = req.params.providerId;

      // Optional auth: continues silently when no credentials are supplied so a
      // provider can instead prove ownership with a signed challenge below.
      await optionalAuthenticate(req, res, () => {});

      if (req.user && OPERATOR_ROLES.includes(req.user.role)) {
        next();
        return;
      }

      // Fall back to proof of payout-address control for the owning provider.
      const challenge = req.header('x-syncro-provider-challenge') ?? '';
      const signature = req.header('x-syncro-provider-signature') ?? '';
      if (!challenge || !signature) {
        res.status(403).json({ error: 'Forbidden', message: 'Not authorized for this provider' });
        return;
      }

      if (!challenge.startsWith(`${ECONOMICS_CHALLENGE_PREFIX}${providerId}:`)) {
        res.status(403).json({ error: 'Forbidden', message: 'Challenge is not bound to this provider' });
        return;
      }

      const payoutAddress = providers.payoutAddressOf(providerId);
      if (!payoutAddress) {
        res.status(404).json({ error: 'Not Found', message: 'Provider not found' });
        return;
      }

      let verified = false;
      try {
        verified = Keypair.fromPublicKey(payoutAddress).verify(
          Buffer.from(challenge),
          Buffer.from(signature, 'base64'),
        );
      } catch {
        verified = false;
      }

      if (!verified) {
        res.status(403).json({ error: 'Forbidden', message: 'Invalid provider signature' });
        return;
      }

      next();
    } catch (error) {
      // The authorizer is async and the provider directory (or anything else
      // it reaches) can throw — a bad lazy require, a dead registry, etc.
      // Forward it so the request fails fast instead of hanging (#1977).
      next(error);
    }
  };
}

export function createV3GatewayRouter(
  customUpstream?: UpstreamProvider,
  deps: V3GatewayRouterDeps = {},
): Router {
  const router = Router();
  const lifecycle = createGatewayLifecycle();
  const providers = deps.providers ?? defaultProviderDirectory();
  const economicsAuthorizer = makeEconomicsAuthorizer(providers);

  const middlewareStack = [
    lifecycle.resolveIdentity,
    lifecycle.resolveRouteAndPrice,
    lifecycle.checkScope,
    lifecycle.checkCap,
    lifecycle.verifyPayment,
    lifecycle.reserveMeter,
    lifecycle.proxyAndCommit(customUpstream),
  ];

  /**
   * Paid-Request Gateway Endpoints (routed generically through the same lifecycle stack)
   * Supports:
   *  - Call-billed route (/proxy)
   *  - Token-billed route (/inference)
   *  - Byte-billed route (/storage)
   *  - Compute/seconds-billed route (/compute)
   *
   * The agent identity is resolved from the authenticated credential by
   * `lifecycle.resolveIdentity`; the `x-syncro-agent-id` header is only a hint
   * and must match the authenticated identity (enforced in resolveIdentity).
   */
  router.post('/proxy', ...middlewareStack);
  router.post('/inference', ...middlewareStack);
  router.post('/storage', ...middlewareStack);
  router.post('/compute', ...middlewareStack);

  /**
   * Mid-stream top-up (streaming reservation cutoff, follow-up to #1446).
   *
   * A metered stream that would overrun its reservation emits a
   * `topup_required` frame and pauses. This endpoint is where the client
   * answers: it supplies fresh channel state covering the additional units.
   * Every admission rule re-runs against the incremental amount — payment
   * proof, spend cap, principal aggregate — and only then is the reservation
   * extended and the stream resumed. A rejection here resolves the waiting
   * stream with "no top-up", which terminates it gracefully and charges
   * exactly the units already delivered.
   */
  router.post('/stream/:reservationId/topup', async (req: Request, res: Response) => {
    const reservationId = req.params.reservationId;
    const pending = streamTopUpBroker.pendingFor(reservationId);

    if (!pending) {
      return res.status(409).json({
        error: 'No pending top-up for this reservation',
        code: 'NO_PENDING_TOPUP',
      });
    }

    const paymentSignatureHeader = req.headers['payment-signature'] as string | undefined;
    if (!paymentSignatureHeader) {
      const contract = process.env.SOROBAN_CONTRACT_ADDRESS;
      if (!contract) {
        return res.status(503).json({
          error: 'Payment challenge unavailable',
          message: 'No payment contract is configured for this network',
        });
      }
      const { challenge, headerValue } = generatePaymentChallenge({
        amount: String(pending.additionalAmount),
        settlementAsset: pending.settlementAsset,
        rate: String(pending.additionalAmount / Math.max(1, pending.additionalUnits)),
        contract,
        chain: `stellar:${process.env.STELLAR_NETWORK ?? 'testnet'}`,
      }, (message) => receiptService.signMessage(message));
      res.setHeader('PAYMENT-REQUIRED', headerValue);
      return res.status(402).json({
        error: 'Payment required: provide a PAYMENT-SIGNATURE header covering the additional units',
        challenge,
      });
    }

    const proof = parsePaymentProof(paymentSignatureHeader);
    if (!proof) {
      return res.status(402).json({
        error: 'Invalid payment proof structure in PAYMENT-SIGNATURE header',
        code: 'INVALID_PROOF_STRUCTURE',
      });
    }

    const verification = verifyPaymentProof(proof, pending.additionalAmount);
    if (!verification.valid) {
      return res.status(402).json({
        error: verification.error,
        code: verification.code,
        details: verification.details,
      });
    }

    // Incremental admission: the extra units must clear the same rails a new
    // call would — spend cap and principal aggregate — before the hold grows.
    const capCheck = spendCapService.canTransact(pending.agentId, pending.additionalAmount);
    if (!capCheck.canTransact) {
      streamTopUpBroker.decline(reservationId, 'spend cap admission failed for top-up');
      return res.status(402).json({
        error: 'Spend cap admission failed for top-up',
        remainingAllowance: capCheck.remainingAllowance,
        requiredAmount: capCheck.requiredAmount,
        reason: capCheck.reason,
      });
    }

    try {
      agentConsoleService.checkPrincipalAdmission(pending.agentId, pending.additionalAmount);
    } catch (error) {
      if (error instanceof AgentConsoleError && error.code === 'principal_daily_cap_exceeded') {
        streamTopUpBroker.decline(reservationId, error.code);
        return res.status(error.status).json({ error: error.code, message: error.message });
      }
      throw error;
    }

    // Fail closed on the durable side too: an extension we cannot persist is
    // not an extension, and the stream must not resume on top of it.
    const extended = meterReservationTracker.extend(
      reservationId,
      pending.additionalUnits,
      pending.additionalAmount,
    );
    if (!extended) {
      streamTopUpBroker.decline(reservationId, 'reservation is no longer held');
      return res.status(409).json({
        error: 'Reservation is no longer held; top-up not applied',
        code: 'RESERVATION_NOT_HELD',
      });
    }

    const ledgerExtension = await meterUsageLedgerService.extend({
      reservationId,
      additionalUnits: pending.additionalUnits,
      additionalAmount: pending.additionalAmount,
    });
    if (!ledgerExtension.extended) {
      meterReservationTracker.release(reservationId, 'Top-up could not be persisted durably');
      await meterUsageLedgerService.release(
        reservationId,
        'Top-up could not be persisted durably',
      );
      streamTopUpBroker.decline(reservationId, 'meter extension write failed');
      return res.status(503).json({
        error: 'Metering unavailable — top-up not applied',
        code: 'METER_TOPUP_UNAVAILABLE',
      });
    }

    streamTopUpBroker.submit(reservationId, {
      topUpId: pending.topUpId,
      additionalUnits: pending.additionalUnits,
      additionalAmount: pending.additionalAmount,
    });

    return res.status(200).json({
      accepted: true,
      reservationId,
      additionalUnits: pending.additionalUnits,
      additionalAmount: pending.additionalAmount,
    });
  });

  /**
   * Explicit Challenge endpoint (402 generation)
   */
  router.get('/challenge', (req, res: Response) => {
    const query = z.object({
      routeId: z.enum(['proxy', 'inference', 'storage', 'compute']).optional(),
    }).strict().safeParse(req.query);
    if (!query.success) {
      return res.status(400).json({
        error: 'Validation Error',
        message: 'Only a valid routeId query parameter is accepted',
      });
    }

    const routeId = query.data.routeId ?? 'proxy';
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
      error: 'Payment required: machine-readable payment instruction challenge',
      challenge,
    });
  });

  /**
   * Unit economics & batching policy metrics endpoint (#1619).
   *
   * Restricted to authenticated operators and the owning provider — margins and
   * volume signals must not be readable by anyone who guesses a provider id.
   */
  router.get('/economics/:providerId', economicsAuthorizer, (req, res: Response) => {
    const providerId = req.params.providerId;

    const parsedTarget = targetPriceSchema.safeParse(req.query.targetPrice ?? 10);
    if (!parsedTarget.success) {
      return res.status(400).json({
        error: 'Validation Error',
        message: 'targetPrice must be a positive number',
      });
    }
    const targetPrice = parsedTarget.data;

    const recommendation = unitEconomicsService.deriveBatchingPolicy(providerId, targetPrice);
    const alerts = unitEconomicsService.getAlerts().filter((a) => a.providerId === providerId);
    return res.json({
      success: true,
      data: {
        recommendation,
        alerts,
      },
    });
  });

  return router;
}

export default createV3GatewayRouter();
