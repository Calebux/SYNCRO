/**
 * Path-security tests for the paid-call gateway (#1950).
 *
 * Coverage:
 *  1. validatePaidCallPath — unit tests for every rejection and acceptance case.
 *  2. processPaidCall path validation — integration path through the service.
 *  3. upstreamCaller origin guard — the assembled target URL must share the
 *     registered provider origin.
 *  4. HTTP-layer end-to-end — bad paths reach the gateway and come back as 400.
 */

import { validatePaidCallPath } from '../src/v3/provider-store';
import type { UpstreamCaller, UpstreamResult } from '../src/v3/gateway-service';
import {
  InMemoryAgentRegistryReader,
  V3GatewayService,
} from '../src/v3/gateway-service';
import { InMemoryProviderStore } from '../src/v3/provider-store';
import { ScopeEnforcer } from '../src/v3/scope-enforcer';
import { InMemoryMeter } from '../../packages/metering/src/meter';
import { Keypair } from '@stellar/stellar-sdk';
import express from 'express';
import request from 'supertest';
import v3GatewayRouter from '../src/routes/v3-gateway';
import { receiptService } from '../src/v3/receipt-runtime';

// ── 1. validatePaidCallPath unit tests ──────────────────────────────────────

describe('validatePaidCallPath', () => {
  // ── Rejections ────────────────────────────────────────────────────────

  describe('rejects protocol-relative URLs', () => {
    it('rejects //attacker.example/x', () => {
      expect(() => validatePaidCallPath('//attacker.example/x')).toThrow('invalid paid-call path');
    });

    it('rejects //attacker.example', () => {
      expect(() => validatePaidCallPath('//attacker.example')).toThrow('invalid paid-call path');
    });
  });

  describe('rejects absolute URLs', () => {
    it('rejects https://attacker.example/x', () => {
      expect(() => validatePaidCallPath('https://attacker.example/x')).toThrow('invalid paid-call path');
    });

    it('rejects http://attacker.example/x', () => {
      expect(() => validatePaidCallPath('http://attacker.example/x')).toThrow('invalid paid-call path');
    });
  });

  describe('rejects empty / bare paths', () => {
    it('rejects empty string', () => {
      expect(() => validatePaidCallPath('')).toThrow('invalid paid-call path');
    });

    it('rejects bare word without leading slash', () => {
      expect(() => validatePaidCallPath('admin')).toThrow('invalid paid-call path');
    });
  });

  describe('rejects dot-segment traversal', () => {
    it('rejects /v1/../admin', () => {
      expect(() => validatePaidCallPath('/v1/../admin')).toThrow('invalid paid-call path');
    });

    it('rejects /v1/../../etc/passwd', () => {
      expect(() => validatePaidCallPath('/v1/../../etc/passwd')).toThrow('invalid paid-call path');
    });

    it('rejects percent-encoded %2e%2e traversal', () => {
      expect(() => validatePaidCallPath('/v1/%2e%2e/admin')).toThrow('invalid paid-call path');
    });

    it('rejects mixed-case %2E%2E traversal', () => {
      expect(() => validatePaidCallPath('/v1/%2E%2E/admin')).toThrow('invalid paid-call path');
    });

    it('rejects /.. at the root', () => {
      expect(() => validatePaidCallPath('/..')).toThrow('invalid paid-call path');
    });
  });

  // ── Acceptances ───────────────────────────────────────────────────────

  describe('accepts valid paths and returns the normalised form', () => {
    it('accepts simple /v1/chat', () => {
      expect(validatePaidCallPath('/v1/chat')).toBe('/v1/chat');
    });

    it('accepts wildcard segment /v1/chat/abc123', () => {
      expect(validatePaidCallPath('/v1/chat/abc123')).toBe('/v1/chat/abc123');
    });

    it('accepts root /', () => {
      expect(validatePaidCallPath('/')).toBe('/');
    });

    it('accepts path with query string in the segment (plain, no actual ?)', () => {
      expect(validatePaidCallPath('/v1/models')).toBe('/v1/models');
    });

    it('normalises single-dot segments', () => {
      // /v1/./chat should normalise to /v1/chat
      const result = validatePaidCallPath('/v1/./chat');
      expect(result).toBe('/v1/chat');
    });

    it('accepts long paths with hyphens and underscores', () => {
      expect(validatePaidCallPath('/v1/chat/completions/batch_jobs/job-abc-123')).toBe(
        '/v1/chat/completions/batch_jobs/job-abc-123',
      );
    });
  });
});

// ── 2. processPaidCall — path rejected before route match or upstream ────────

describe('V3GatewayService.processPaidCall path validation (#1950)', () => {
  let service: V3GatewayService;
  let providerId: string;
  let agentId: string;
  let channelId: string;
  const calledWith: Array<{ path: string; upstreamBaseUrl: string }> = [];

  beforeAll(async () => {
    process.env.STELLAR_NETWORK = 'testnet';

    const store = new InMemoryProviderStore();
    const reader = new InMemoryAgentRegistryReader();
    const enforcer = new ScopeEnforcer(reader);
    const meter = new InMemoryMeter();

    const upstream: UpstreamCaller = {
      async call(args): Promise<UpstreamResult> {
        calledWith.push({ path: args.path, upstreamBaseUrl: args.upstreamBaseUrl });
        return { status: 200, body: { ok: true } };
      },
    };

    service = new V3GatewayService(store, enforcer, receiptService, upstream, meter);

    // Register a provider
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

    providerId = prov.providerId;
    agentId = 'test-agent';
    channelId = 'ch-1';

    // Register a route and grant the agent scope
    service.registerRoute({
      providerId,
      pathPattern: '/v1/*',
      method: 'POST',
      unit: 'call',
      priceStroops: 1,
      quantityExtractor: 'constant:1',
    });

    reader.setGrant({
      agentId,
      scopes: ['POST:/v1/*'],
      expiresAt: null,
      revokedAt: null,
    });

    meter.setLimit(agentId, 1_000_000);
  });

  beforeEach(() => {
    calledWith.length = 0;
  });

  const badPaths = [
    '//attacker.example/x',
    'https://attacker.example/x',
    '/v1/../admin',
    '/v1/%2e%2e/admin',
    '/v1/%2E%2E/admin',
    '',
    'noslash',
  ];

  for (const path of badPaths) {
    it(`rejects "${path}" with PaidCallRequestError before touching upstream`, async () => {
      await expect(
        service.processPaidCall({
          providerId,
          method: 'POST',
          path,
          body: {},
          query: {},
          agentId,
          fxRateQuote: { rate: 1, source: 'none', observedAt: '2026-01-01T00:00:00.000Z' },
          channelId,
          stateNonce: 1,
        }),
      ).rejects.toThrow('invalid paid-call path');
      expect(calledWith).toHaveLength(0);
    });
  }

  it('passes the normalised path to the upstream caller', async () => {
    // /v1/./chat normalises to /v1/chat
    await service.processPaidCall({
      providerId,
      method: 'POST',
      path: '/v1/./chat',
      body: {},
      query: {},
      agentId,
      fxRateQuote: { rate: 1, source: 'none', observedAt: '2026-01-01T00:00:00.000Z' },
      channelId,
      stateNonce: 2,
    });
    expect(calledWith).toHaveLength(1);
    expect(calledWith[0].path).toBe('/v1/chat');
  });
});

// ── 3. upstreamCaller origin guard ──────────────────────────────────────────

describe('upstreamCaller origin guard (#1950)', () => {
  /**
   * Build a minimal upstreamCaller implementation that mirrors the one in
   * v3-gateway.ts (without the full router). This tests the guard logic
   * directly without needing express.
   */
  function makeUpstreamCaller(fetchFn: (url: string, opts: any) => Promise<any>): UpstreamCaller {
    return {
      async call({ upstreamBaseUrl, method, path, body }): Promise<UpstreamResult> {
        const base = new URL(upstreamBaseUrl);
        const target = new URL(path, upstreamBaseUrl);

        if (target.origin !== base.origin) {
          throw new Error(
            `upstream target origin ${target.origin} does not match registered origin ${base.origin}`,
          );
        }

        const response = await fetchFn(target.toString(), {
          method: method.toUpperCase(),
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        let payload: unknown = null;
        try { payload = await response.json(); } catch { payload = await response.text(); }
        return { status: response.status, body: payload };
      },
    };
  }

  it('allows a path that stays on the registered origin', async () => {
    const fetched: string[] = [];
    const caller = makeUpstreamCaller(async (url: string) => {
      fetched.push(url);
      return { status: 200, json: async () => ({}), text: async () => '{}' };
    });

    await caller.call({
      upstreamBaseUrl: 'https://provider.example',
      method: 'POST',
      path: '/v1/chat',
      body: {},
    });

    expect(fetched).toEqual(['https://provider.example/v1/chat']);
  });

  it('rejects when the target origin differs from the registered origin', async () => {
    const caller = makeUpstreamCaller(async () => ({ status: 200, json: async () => ({}), text: async () => '{}' }));

    // Even though validatePaidCallPath would have caught these, we verify the
    // origin guard is an independent last-line defence.
    await expect(
      caller.call({
        upstreamBaseUrl: 'https://provider.example',
        method: 'POST',
        // A path that somehow slips through as absolute
        path: 'https://attacker.example/x',
        body: {},
      }),
    ).rejects.toThrow(/origin.*does not match/);
  });

  it('the target origin can never differ from the registered upstream origin for well-formed paths', () => {
    // Property test: for any registered upstreamBaseUrl and any single-slash
    // path, new URL(path, base).origin === new URL(base).origin.
    const bases = [
      'https://provider.example',
      'https://api.acme.com/v1',
      'http://internal.local:8080',
    ];
    const paths = [
      '/v1/chat',
      '/v1/models',
      '/',
      '/v1/chat/completions/batch/job-123',
    ];

    for (const base of bases) {
      for (const path of paths) {
        const target = new URL(path, base);
        const origin = new URL(base).origin;
        expect(target.origin).toBe(origin);
      }
    }
  });
});

// ── 4. HTTP-layer end-to-end ─────────────────────────────────────────────────

describe('v3 gateway HTTP: bad paths are rejected 400 (#1950)', () => {
  beforeEach(() => {
    process.env.ENABLE_TESTNET_ACTIONS = 'true';
    process.env.STELLAR_NETWORK = 'testnet';
    (global as any).fetch = jest.fn().mockResolvedValue({
      status: 200,
      async json() { return { ok: true }; },
      async text() { return '{"ok":true}'; },
    });
  });

  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/v3', v3GatewayRouter);
    return app;
  }

  async function onboardProvider(app: express.Express) {
    const kp = Keypair.random();
    const reg = await request(app).post('/api/v3/providers').send({
      identity: 'provider-a',
      payoutAddress: kp.publicKey(),
      upstreamBaseUrl: 'https://provider.example',
      agreementTerms: 'tos:v1',
      mode: 'staging',
    });
    const { providerId, providerSecret } = reg.body.data as { providerId: string; providerSecret: string };

    const ch = await request(app).post(`/api/v3/providers/${providerId}/payout-challenge`).send({});
    const challenge = ch.body.data.challenge as string;
    const sig = Buffer.from(kp.sign(Buffer.from(challenge))).toString('base64');
    await request(app).post(`/api/v3/providers/${providerId}/payout-verify`).send({ signature: sig });

    await request(app)
      .post(`/api/v3/providers/${providerId}/routes`)
      .set('x-provider-key', providerSecret)
      .send({ pathPattern: '/v1/*', method: 'POST', unit: 'call', priceStroops: 1 })
      .expect(201);

    await request(app).post('/api/v3/registry/grants').send({
      agentId: 'agent-sec',
      scopes: ['POST:/v1/*'],
    }).expect(201);

    return { providerId };
  }

  const badPaths = [
    { label: 'protocol-relative', path: '//attacker.example/x' },
    { label: 'absolute HTTPS URL', path: 'https://attacker.example/x' },
    { label: 'dot-dot traversal', path: '/v1/../admin' },
    { label: 'percent-encoded dot-dot', path: '/v1/%2e%2e/admin' },
    { label: 'empty string', path: '' },
  ];

  for (const { label, path } of badPaths) {
    it(`rejects ${label} path with 400 GATEWAY_BAD_REQUEST`, async () => {
      const app = buildApp();
      const { providerId } = await onboardProvider(app);

      const res = await request(app)
        .post('/api/v3/gateway/paid')
        .set('x-syncro-agent-id', 'agent-sec')
        .send({
          providerId,
          path,
          channelId: 'ch-sec',
          stateNonce: 1,
        });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('GATEWAY_BAD_REQUEST');
      expect((global as any).fetch).not.toHaveBeenCalled();
    });
  }

  it('allows a valid path and proxies to upstream', async () => {
    const app = buildApp();
    const { providerId } = await onboardProvider(app);

    const res = await request(app)
      .post('/api/v3/gateway/paid')
      .set('x-syncro-agent-id', 'agent-sec')
      .send({
        providerId,
        path: '/v1/chat',
        channelId: 'ch-sec-ok',
        stateNonce: 2,
      });

    expect(res.status).toBe(200);
    expect((global as any).fetch).toHaveBeenCalledTimes(1);
    // The upstream URL must stay on provider.example
    const calledUrl = (global as any).fetch.mock.calls[0][0] as string;
    expect(new URL(calledUrl).origin).toBe('https://provider.example');
  });
});
