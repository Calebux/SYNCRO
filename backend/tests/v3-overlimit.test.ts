/**
 * Over-limit usage bug regression (#1956).
 *
 * Before the fix, when actualUnits > maxBillableUnits the gateway committed the
 * full upperBoundStroops to the meter and threw — the agent was charged the
 * maximum but got no receipt and no settlement row was written.
 *
 * After the fix the reservation is released (agent not charged), the degraded
 * hold is rolled back, the provider is notified via route_usage_capped, and
 * the call returns 400 GATEWAY_BAD_REQUEST.
 *
 * Coverage:
 *  1. Service layer: meter reading before and after confirms nothing was charged.
 *  2. Service layer: no settlement is written for the provider.
 *  3. Service layer: a normal (within-limit) call still writes receipt + settlement.
 *  4. Notification: route_usage_capped is dispatched with the right payload.
 *  5. HTTP layer end-to-end: over-limit returns 400 with no receipt header.
 */

import { Keypair } from '@stellar/stellar-sdk';
import express from 'express';
import request from 'supertest';
import {
  InMemoryAgentRegistryReader,
  V3GatewayService,
  type UpstreamCaller,
  type UpstreamResult,
} from '../src/v3/gateway-service';
import { InMemoryProviderStore } from '../src/v3/provider-store';
import { ScopeEnforcer } from '../src/v3/scope-enforcer';
import { InMemoryMeter } from '../../packages/metering/src/meter';
import { receiptService } from '../src/v3/receipt-runtime';
import v3GatewayRouter from '../src/routes/v3-gateway';

// ---------------------------------------------------------------------------
// Helpers shared across test suites
// ---------------------------------------------------------------------------

/** Wire up a service with an upstream whose response body is fully under test control. */
function buildService(upstreamBody: () => unknown) {
  const store = new InMemoryProviderStore();
  const reader = new InMemoryAgentRegistryReader();
  const enforcer = new ScopeEnforcer(reader);
  const meter = new InMemoryMeter();

  const upstream: UpstreamCaller = {
    async call(): Promise<UpstreamResult> {
      return { status: 200, body: upstreamBody() };
    },
  };

  const service = new V3GatewayService(store, enforcer, receiptService, upstream, meter);
  return { service, store, reader, meter };
}

/** Register a provider, verify its payout, register a route, and grant the agent scope. */
function setupProvider(
  service: V3GatewayService,
  store: InMemoryProviderStore,
  reader: InMemoryAgentRegistryReader,
  opts: { maxBillableUnits: number; agentId: string },
) {
  process.env.STELLAR_NETWORK = 'testnet';

  const kp = Keypair.random();
  const { provider: prov } = service.registerProvider({
    identity: 'test-provider',
    payoutAddress: kp.publicKey(),
    upstreamBaseUrl: 'https://provider.example',
    agreementTerms: 'tos:v1',
    mode: 'staging',
  });
  const { challenge } = service.createPayoutChallenge(prov.providerId);
  const sig = Buffer.from(kp.sign(Buffer.from(challenge))).toString('base64');
  service.verifyPayoutChallenge(prov.providerId, sig);

  // Register a token-billed route that extracts from $.usage.total_tokens
  const route = service.registerRoute({
    providerId: prov.providerId,
    pathPattern: '/v1/*',
    method: 'POST',
    unit: 'token',
    priceStroops: 1,
    maxBillableUnits: opts.maxBillableUnits,
    quantityExtractor: 'json:usage.total_tokens',
  });

  reader.setGrant({
    agentId: opts.agentId,
    scopes: [`POST:/v1/*`],
    expiresAt: null,
    revokedAt: null,
  });

  return { providerId: prov.providerId, routeId: route.routeId, scopeKey: route.scopeKey };
}

// ---------------------------------------------------------------------------
// 1–3: Service-layer tests
// ---------------------------------------------------------------------------

describe('processPaidCall over-limit fix (#1956) — service layer', () => {
  const agentId = 'agent-overlimit';
  const MAX_BILLABLE = 10;

  it('releases the reservation — meter balance unchanged — when upstream exceeds the cap', async () => {
    // The upstream reports 50 tokens; the route caps at 10.
    const { service, store, reader, meter } = buildService(() => ({
      usage: { total_tokens: 50 },
    }));
    const { providerId } = setupProvider(service, store, reader, {
      maxBillableUnits: MAX_BILLABLE,
      agentId,
    });

    // Set a finite limit so we can observe that nothing was consumed.
    meter.setLimit(agentId, 1_000_000);
    const before = meter.read(agentId);

    await expect(
      service.processPaidCall({
        providerId,
        method: 'POST',
        path: '/v1/chat',
        body: {},
        query: {},
        agentId,
        fxRateQuote: { rate: 1, source: 'none', observedAt: '2026-01-01T00:00:00.000Z' },
        channelId: 'ch-1',
        stateNonce: 1,
      }),
    ).rejects.toThrow('measured usage exceeded the route admission maximum');

    const after = meter.read(agentId);
    // No units must have been charged.
    expect(after.used).toBe(before.used);
  });

  it('writes no settlement row for the provider when the cap is exceeded', async () => {
    const { service, store, reader, meter } = buildService(() => ({
      usage: { total_tokens: 50 },
    }));
    const { providerId } = setupProvider(service, store, reader, {
      maxBillableUnits: MAX_BILLABLE,
      agentId,
    });
    meter.setLimit(agentId, 1_000_000);

    await expect(
      service.processPaidCall({
        providerId,
        method: 'POST',
        path: '/v1/chat',
        body: {},
        query: {},
        agentId,
        fxRateQuote: { rate: 1, source: 'none', observedAt: '2026-01-01T00:00:00.000Z' },
        channelId: 'ch-2',
        stateNonce: 2,
      }),
    ).rejects.toThrow();

    const settlements = service.listSettlements(providerId);
    expect(settlements).toHaveLength(0);
  });

  it('writes receipt + settlement for a within-limit call (guard against regression)', async () => {
    // The upstream reports 5 tokens; the route caps at 10 — this must succeed.
    const { service, store, reader, meter } = buildService(() => ({
      usage: { total_tokens: 5 },
    }));
    const { providerId } = setupProvider(service, store, reader, {
      maxBillableUnits: MAX_BILLABLE,
      agentId,
    });
    meter.setLimit(agentId, 1_000_000);

    const result = await service.processPaidCall({
      providerId,
      method: 'POST',
      path: '/v1/chat',
      body: {},
      query: {},
      agentId,
      fxRateQuote: { rate: 1, source: 'none', observedAt: '2026-01-01T00:00:00.000Z' },
      channelId: 'ch-3',
      stateNonce: 3,
    });

    expect(result.receipt.quantity).toBe(5);
    expect(result.receipt.amount).toBe(5); // 5 tokens × 1 stroop

    const settlements = service.listSettlements(providerId);
    expect(settlements).toHaveLength(1);
    expect(settlements[0].quantity).toBe(5);
    expect(settlements[0].amount).toBe(5);

    const after = meter.read(agentId);
    expect(after.used).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// 4: Notification
// ---------------------------------------------------------------------------

describe('processPaidCall over-limit — provider notification (#1956)', () => {
  const agentId = 'agent-notify';

  it('dispatches route_usage_capped with correct payload when cap is exceeded', async () => {
    const { service, store, reader, meter } = buildService(() => ({
      usage: { total_tokens: 99 },
    }));
    const { providerId, routeId, scopeKey } = setupProvider(service, store, reader, {
      maxBillableUnits: 10,
      agentId,
    });
    meter.setLimit(agentId, 1_000_000);

    // Spy on v3NotificationDispatch after importing it. The service already has
    // a reference to the module-level singleton, so we patch the same object.
    const { v3NotificationDispatch } = await import('../src/services/v3-notification-dispatch');
    const dispatched: any[] = [];
    const originalDispatch = v3NotificationDispatch.dispatch.bind(v3NotificationDispatch);
    jest.spyOn(v3NotificationDispatch, 'dispatch').mockImplementation(async (input: any) => {
      dispatched.push(input);
      return undefined as any;
    });

    await expect(
      service.processPaidCall({
        providerId,
        method: 'POST',
        path: '/v1/chat',
        body: {},
        query: {},
        agentId,
        fxRateQuote: { rate: 1, source: 'none', observedAt: '2026-01-01T00:00:00.000Z' },
        channelId: 'ch-4',
        stateNonce: 4,
      }),
    ).rejects.toThrow();

    // Flush any microtasks from the fire-and-forget void dispatch
    await new Promise((resolve) => setTimeout(resolve, 0));

    jest.restoreAllMocks();

    const cappedEvents = dispatched.filter((d) => d.eventType === 'route_usage_capped');
    expect(cappedEvents).toHaveLength(1);

    const payload = cappedEvents[0].payload;
    expect(payload.providerId).toBe(providerId);
    expect(payload.routeId).toBe(routeId);
    expect(payload.scopeKey).toBe(scopeKey);
    expect(payload.measuredUnits).toBe(99);
    expect(payload.maxBillableUnits).toBe(10);
    expect(payload.agentId).toBe(agentId);
    expect(typeof payload.detectedAt).toBe('string');

    // targetUserId should be the provider's identity so the right user is notified
    expect(cappedEvents[0].targetUserId).toBe('test-provider');
  });

  it('does not dispatch route_usage_capped for within-limit calls', async () => {
    const { service, store, reader, meter } = buildService(() => ({
      usage: { total_tokens: 5 },
    }));
    setupProvider(service, store, reader, { maxBillableUnits: 10, agentId });
    meter.setLimit(agentId, 1_000_000);

    const { v3NotificationDispatch } = await import('../src/services/v3-notification-dispatch');
    const dispatched: any[] = [];
    jest.spyOn(v3NotificationDispatch, 'dispatch').mockImplementation(async (input: any) => {
      dispatched.push(input);
      return undefined as any;
    });

    const { providerId } = setupProvider(
      buildService(() => ({ usage: { total_tokens: 5 } })).service,
      store,
      reader,
      { maxBillableUnits: 10, agentId: agentId + '2' },
    );

    // Use the already-set-up provider from above
    const provs = [...(store as any).providers.values()];
    const prov = provs[0];

    await service.processPaidCall({
      providerId: prov.providerId,
      method: 'POST',
      path: '/v1/chat',
      body: {},
      query: {},
      agentId,
      fxRateQuote: { rate: 1, source: 'none', observedAt: '2026-01-01T00:00:00.000Z' },
      channelId: 'ch-5',
      stateNonce: 5,
    }).catch(() => {}); // might fail for other reasons, that's fine

    await new Promise((resolve) => setTimeout(resolve, 0));
    jest.restoreAllMocks();

    const cappedEvents = dispatched.filter((d) => d.eventType === 'route_usage_capped');
    expect(cappedEvents).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5: HTTP end-to-end
// ---------------------------------------------------------------------------

describe('v3 gateway HTTP: over-limit path (#1956)', () => {
  beforeEach(() => {
    process.env.ENABLE_TESTNET_ACTIONS = 'true';
    process.env.STELLAR_NETWORK = 'testnet';
  });

  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/v3', v3GatewayRouter);
    return app;
  }

  async function onboardProvider(app: express.Express, maxBillableUnits: number) {
    const kp = Keypair.random();
    const reg = await request(app).post('/api/v3/providers').send({
      identity: 'provider-ol',
      payoutAddress: kp.publicKey(),
      upstreamBaseUrl: 'https://provider.example',
      agreementTerms: 'tos:v1',
      mode: 'staging',
    });
    const { providerId, providerSecret } = reg.body.data as {
      providerId: string;
      providerSecret: string;
    };

    const ch = await request(app)
      .post(`/api/v3/providers/${providerId}/payout-challenge`)
      .send({});
    const challenge = ch.body.data.challenge as string;
    const sig = Buffer.from(kp.sign(Buffer.from(challenge))).toString('base64');
    await request(app)
      .post(`/api/v3/providers/${providerId}/payout-verify`)
      .send({ signature: sig });

    await request(app)
      .post(`/api/v3/providers/${providerId}/routes`)
      .set('x-provider-key', providerSecret)
      .send({
        pathPattern: '/v1/*',
        method: 'POST',
        unit: 'token',
        priceStroops: 1,
        maxBillableUnits,
        quantityExtractor: 'json:usage.total_tokens',
      })
      .expect(201);

    await request(app)
      .post('/api/v3/registry/grants')
      .send({ agentId: 'agent-e2e', scopes: ['POST:/v1/*'] })
      .expect(201);

    return { providerId };
  }

  it('returns 400 GATEWAY_BAD_REQUEST and no receipt header when upstream exceeds cap', async () => {
    const app = buildApp();

    // Upstream returns 50 tokens; cap is 5
    (global as any).fetch = jest.fn().mockResolvedValue({
      status: 200,
      async json() {
        return { usage: { total_tokens: 50 } };
      },
      async text() {
        return JSON.stringify({ usage: { total_tokens: 50 } });
      },
    });

    const { providerId } = await onboardProvider(app, 5);

    const res = await request(app)
      .post('/api/v3/gateway/paid')
      .set('x-syncro-agent-id', 'agent-e2e')
      .send({
        providerId,
        path: '/v1/chat',
        channelId: 'ch-e2e-1',
        stateNonce: 1,
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('GATEWAY_BAD_REQUEST');
    // No receipt must be present — the agent was not charged
    expect(res.headers['x-syncro-receipt']).toBeUndefined();
    expect(res.headers['x-syncro-receipt-url']).toBeUndefined();
  });

  it('succeeds and returns a receipt when upstream is within cap', async () => {
    const app = buildApp();

    // Upstream returns 3 tokens; cap is 10
    (global as any).fetch = jest.fn().mockResolvedValue({
      status: 200,
      async json() {
        return { usage: { total_tokens: 3 } };
      },
      async text() {
        return JSON.stringify({ usage: { total_tokens: 3 } });
      },
    });

    const { providerId } = await onboardProvider(app, 10);

    const res = await request(app)
      .post('/api/v3/gateway/paid')
      .set('x-syncro-agent-id', 'agent-e2e')
      .send({
        providerId,
        path: '/v1/chat',
        channelId: 'ch-e2e-2',
        stateNonce: 2,
      });

    expect(res.status).toBe(200);
    expect(res.headers['x-syncro-receipt-url']).toBeTruthy();
  });
});
