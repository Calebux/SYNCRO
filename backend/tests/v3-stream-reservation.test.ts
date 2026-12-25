import request from 'supertest';
import express from 'express';
import { Keypair } from '@stellar/stellar-sdk';
import { createV3GatewayRouter, ProviderDirectory } from '../src/routes/v3/gateway';
import {
  challengeNonceStore,
  defaultChannelStateStore,
} from '../src/services/v3/payment-challenge-service';
import { spendCapService } from '../src/services/v3/spend-cap-service';
import { unitEconomicsService } from '../src/services/v3/unit-economics-service';
import {
  meterReservationTracker,
  meteredRouteRegistry,
} from '../src/services/v3/gateway-lifecycle';
import { streamTopUpBroker } from '../src/services/v3/stream-reservation';

/**
 * Streaming reservation cutoff — the follow-up to unit metering (#1446).
 *
 * A streamed response is metered chunk by chunk against the reservation it
 * reserved at admission. When the delivered quantity would pass the reserved
 * units, the gateway either takes a mid-stream top-up (fresh channel state
 * covering the additional units) or terminates the stream cleanly. Either way
 * the final charge is exactly the quantity that was delivered.
 */

interface StreamFrame {
  type: string;
  [key: string]: unknown;
}

function parseFrames(body: string): StreamFrame[] {
  return body
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as StreamFrame);
}

function registerInferenceStreamRoute(overrides: {
  topUpDeadlineMs: number;
  topUpUnits?: number;
}): void {
  meteredRouteRegistry.registerRoute({
    path: '/api/v3/gateway/inference',
    unitName: 'tokens',
    unitPrice: 0.1,
    settlementAsset: 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
    reservationBound: 100,
    requiredScope: 'llm:call',
    providerId: 'provider_testnet_1',
    ...overrides,
  });
}

function setSpendCap(agentId: string, onChainCap: number): void {
  spendCapService.setCap({
    cardId: 900,
    agentId,
    onChainCap,
    consumedLocal: 0,
    lastSettledOnChainCap: onChainCap,
    dailyLimit: 0,
    monthlyLimit: 0,
    status: 'active',
    expiresAt: 0,
  });
}

function basePaymentProof(sequenceNumber: number, nonce: string, userBalance: number) {
  return {
    channelId: 'chan_stream',
    sequenceNumber,
    userBalance,
    executorBalance: 0,
    totalDeposited: userBalance,
    nonce,
    signature: 'mock_valid_signature',
    payerAddress: 'G_PAYER',
  };
}

function proofHeader(proof: unknown): string {
  return Buffer.from(JSON.stringify(proof)).toString('base64');
}

async function waitForPendingTopUp(timeoutMs = 5_000): Promise<{
  reservationId: string;
  topUpId: string;
  additionalUnits: number;
  additionalAmount: number;
}> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pending = streamTopUpBroker.listPending();
    if (pending.length > 0) {
      const first = pending[0];
      return {
        reservationId: first.reservationId,
        topUpId: first.topUpId,
        additionalUnits: first.additionalUnits,
        additionalAmount: first.additionalAmount,
      };
    }
    if (Date.now() > deadline) throw new Error('no pending top-up appeared in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('V3 gateway streaming reservation cutoff', () => {
  let app: express.Express;
  let providerKeypair: Keypair;
  let providerDirectory: ProviderDirectory;

  beforeEach(() => {
    challengeNonceStore.clear();
    defaultChannelStateStore.clear();
    spendCapService.clear();
    unitEconomicsService.clear();
    meterReservationTracker.clear();
    streamTopUpBroker.clear();
    meteredRouteRegistry.clear();

    providerKeypair = Keypair.random();
    providerDirectory = {
      payoutAddressOf: (providerId: string) =>
        providerId === 'provider_test' ? providerKeypair.publicKey() : null,
    };
    app = express();
    app.use(express.json());
    app.use('/api/v3/gateway', createV3GatewayRouter(undefined, { providers: providerDirectory }));

    defaultChannelStateStore.setChannelMembers('chan_stream', {
      payer: 'G_PAYER',
      provider: 'G_PROVIDER',
    });
    defaultChannelStateStore.setLatestSequence('chan_stream', 0);
  });

  function startStreamCall(agentId: string, chunks: unknown[]) {
    return request(app)
      .post('/api/v3/gateway/inference')
      .set('Authorization', `Bearer ${agentId}`)
      .set('PAYMENT-SIGNATURE', proofHeader(basePaymentProof(1, 'nonce_stream_open', 500)))
      .send({ stream: true, streamChunks: chunks });
  }

  it('cuts the stream off at the reservation and charges exactly what was delivered', async () => {
    registerInferenceStreamRoute({ topUpDeadlineMs: 150 });
    const agentId = 'agent_stream_cutoff';
    setSpendCap(agentId, 500);

    // 60 + 40 tokens fit inside the 100-token hold; the 35-token chunk would
    // overrun it, so the stream must stop before forwarding that chunk.
    const res = await startStreamCall(agentId, [
      { usage: { total_tokens: 60 } },
      { usage: { total_tokens: 40 } },
      { usage: { total_tokens: 35 } },
      { usage: { total_tokens: 65 } },
    ]);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    expect(res.headers['x-syncro-reservation-id']).toBeDefined();

    const frames = parseFrames(res.text);
    const chunkFrames = frames.filter((f) => f.type === 'chunk');
    const topUpFrames = frames.filter((f) => f.type === 'topup_required');
    const terminated = frames.find((f) => f.type === 'terminated');

    // Only the units the reservation covered were forwarded.
    expect(chunkFrames).toHaveLength(2);
    expect(topUpFrames).toHaveLength(1);
    expect(topUpFrames[0].deliveredUnits).toBe(100);
    expect(topUpFrames[0].reservedUnits).toBe(100);
    expect(topUpFrames[0].additionalUnits).toBe(100);
    expect(topUpFrames[0].additionalAmount).toBe(10);
    expect(typeof topUpFrames[0].topUpPath).toBe('string');

    // Clean termination: a terminator frame carrying the exact settlement,
    // then a normally ended response — not a severed connection.
    expect(terminated).toBeDefined();
    expect(terminated!.reason).toBe('reservation_exhausted');
    expect(terminated!.deliveredUnits).toBe(100);
    expect(terminated!.chargedUnits).toBe(100);
    expect(terminated!.chargedAmount).toBe(10);

    const receipt = terminated!.receipt as Record<string, unknown>;
    expect(receipt.unitName).toBe('tokens');
    expect(receipt.units).toBe(100);
    expect(receipt.cost).toBe(10);
    expect(receipt.fallbackUsed).toBe(false);
    expect(receipt.streamTerminated).toBe(true);
    expect(receipt.terminationReason).toBe('reservation_exhausted');

    // The reservation settled exactly: committed (not stranded), at the
    // delivered units rather than the reservation-bound fallback, with the
    // cap and ledger consuming the same figure.
    const record = meterReservationTracker.listOpenForAgent(agentId);
    expect(record).toHaveLength(0);
    expect(meterReservationTracker.getStrandedCount()).toBe(0);
    const cap = spendCapService.getCap(agentId);
    expect(cap!.consumedLocal).toBe(10);
  });

  it('resumes the stream after a verified mid-stream top-up and charges the full delivery', async () => {
    registerInferenceStreamRoute({ topUpDeadlineMs: 5_000, topUpUnits: 100 });
    const agentId = 'agent_stream_topup';
    setSpendCap(agentId, 500);

    const streamDone = startStreamCall(agentId, [
      { usage: { total_tokens: 60 } },
      { usage: { total_tokens: 40 } },
      { usage: { total_tokens: 35 } },
      { usage: { total_tokens: 65 } },
    ]);

    // The client answers the topup_required frame on the top-up endpoint with
    // fresh channel state covering the additional units.
    const pending = await waitForPendingTopUp();
    expect(pending.additionalUnits).toBe(100);
    expect(pending.additionalAmount).toBe(10);

    const topUpRes = await request(app)
      .post(`/api/v3/gateway/stream/${pending.reservationId}/topup`)
      .set('PAYMENT-SIGNATURE', proofHeader(basePaymentProof(2, 'nonce_stream_topup', 500)))
      .send({ topUpId: pending.topUpId });

    expect(topUpRes.status).toBe(200);
    expect(topUpRes.body.accepted).toBe(true);
    expect(topUpRes.body.additionalUnits).toBe(100);

    const res = await streamDone;
    expect(res.status).toBe(200);

    const frames = parseFrames(res.text);
    expect(frames.filter((f) => f.type === 'chunk')).toHaveLength(4);
    expect(frames.some((f) => f.type === 'topup_required')).toBe(true);

    const completed = frames.find((f) => f.type === 'completed');
    expect(completed).toBeDefined();
    expect(completed!.deliveredUnits).toBe(200);
    expect(completed!.chargedUnits).toBe(200);
    expect(completed!.chargedAmount).toBe(20);

    const receipt = completed!.receipt as Record<string, unknown>;
    expect(receipt.units).toBe(200);
    expect(receipt.cost).toBe(20);
    expect(receipt.streamTerminated).toBe(false);

    // The hold grew to cover the full delivery and settled at it exactly.
    expect(meterReservationTracker.getStrandedCount()).toBe(0);
    const cap = spendCapService.getCap(agentId);
    expect(cap!.consumedLocal).toBe(20);
  });

  it('terminates the stream exactly when the top-up is refused by cap admission', async () => {
    registerInferenceStreamRoute({ topUpDeadlineMs: 5_000, topUpUnits: 100 });
    const agentId = 'agent_stream_topup_denied';
    // Admission of the call itself fits (10 <= 15) but the incremental 10
    // units do not (10 > 5 remaining), so the top-up must be refused.
    setSpendCap(agentId, 15);

    const streamDone = startStreamCall(agentId, [
      { usage: { total_tokens: 60 } },
      { usage: { total_tokens: 40 } },
      { usage: { total_tokens: 35 } },
    ]);

    const pending = await waitForPendingTopUp();
    const topUpRes = await request(app)
      .post(`/api/v3/gateway/stream/${pending.reservationId}/topup`)
      .set('PAYMENT-SIGNATURE', proofHeader(basePaymentProof(2, 'nonce_stream_deny', 500)))
      .send({ topUpId: pending.topUpId });

    expect(topUpRes.status).toBe(402);
    expect(topUpRes.body.remainingAllowance).toBe(5);
    expect(topUpRes.body.requiredAmount).toBe(10);

    const res = await streamDone;
    expect(res.status).toBe(200);

    const frames = parseFrames(res.text);
    const terminated = frames.find((f) => f.type === 'terminated');
    expect(terminated).toBeDefined();
    expect(terminated!.reason).toBe('reservation_exhausted');
    expect(terminated!.chargedUnits).toBe(100);
    expect(terminated!.chargedAmount).toBe(10);
    expect(frames.filter((f) => f.type === 'chunk')).toHaveLength(2);
    expect(meterReservationTracker.getStrandedCount()).toBe(0);
    expect(spendCapService.getCap(agentId)!.consumedLocal).toBe(10);
  });

  it('answers 409 when no top-up is pending for the reservation', async () => {
    const res = await request(app)
      .post('/api/v3/gateway/stream/res_does_not_exist/topup')
      .set('PAYMENT-SIGNATURE', proofHeader(basePaymentProof(1, 'nonce_no_pending', 500)))
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('NO_PENDING_TOPUP');
  });
});
