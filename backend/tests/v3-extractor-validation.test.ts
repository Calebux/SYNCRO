/**
 * quantityExtractor grammar validation at route registration and revision
 * (issue #1951).
 *
 * Before this fix the grammar check only ran inside extractMeasuredQuantity,
 * which is called after the upstream has already served the call. A typo
 * therefore surfaced on the first paid call rather than at registration time.
 *
 * Tests are split into three layers:
 *   1. parseQuantityExtractor unit tests — the shared parser used everywhere.
 *   2. InMemoryProviderStore unit tests — registration and revision both
 *      reject invalid extractors via the same parser.
 *   3. HTTP integration tests — POST /routes and PATCH /routes/:routeId both
 *      return 400 for invalid extractors.
 */

import express from 'express';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';
import { parseQuantityExtractor } from '../src/v3/pricing';
import { InMemoryProviderStore } from '../src/v3/provider-store';
import v3GatewayRouter from '../src/routes/v3-gateway';

// ── 1. parseQuantityExtractor unit tests ───────────────────────────────────

describe('parseQuantityExtractor', () => {
  describe('valid extractors', () => {
    it('accepts constant:1', () => {
      expect(parseQuantityExtractor('constant:1')).toEqual({ kind: 'constant', value: 1 });
    });

    it('accepts a single-segment JSONPath', () => {
      expect(parseQuantityExtractor('json:tokens')).toEqual({
        kind: 'json',
        segments: ['tokens'],
      });
    });

    it('accepts a multi-segment JSONPath', () => {
      expect(parseQuantityExtractor('json:usage.total_tokens')).toEqual({
        kind: 'json',
        segments: ['usage', 'total_tokens'],
      });
    });

    it('accepts a deeply nested path', () => {
      expect(parseQuantityExtractor('json:a.b.c')).toEqual({
        kind: 'json',
        segments: ['a', 'b', 'c'],
      });
    });

    it('accepts underscore-prefixed field names', () => {
      expect(parseQuantityExtractor('json:_meta.count')).toEqual({
        kind: 'json',
        segments: ['_meta', 'count'],
      });
    });
  });

  describe('invalid extractors', () => {
    const invalid = [
      // constant needs a non-negative number
      'constant:',
      'constant',
      'constant:abc',
      'constant:-1',
      // missing form prefix
      'tokens',
      '.tokens',
      // empty path
      'json:',
      // array subscript syntax (not in grammar)
      'json:tokens[0]',
      // numeric-prefixed segment
      'json:0tokens',
      // space in path
      'json:a b',
      // double-dot
      'json:a..b',
      // trailing dot
      'json:a.b.',
      // only bytes:response exists
      'bytes:request',
      // arbitrary string
      'custom_extractor',
      // empty string (also caught by Zod min(1), but defence-in-depth)
      '',
    ];

    for (const extractor of invalid) {
      it(`rejects "${extractor}"`, () => {
        expect(() => parseQuantityExtractor(extractor)).toThrow();
      });
    }
  });
});

// ── 2. InMemoryProviderStore unit tests ────────────────────────────────────

function makeStore() {
  return new InMemoryProviderStore();
}

function registerProvider(store: InMemoryProviderStore) {
  const { provider: prov } = store.registerProvider({
    identity: 'test',
    payoutAddress: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGDVG3AIR6YPV66SGJBW',
    upstreamBaseUrl: 'https://example.com',
    agreementTerms: 'tos:v1',
    mode: 'staging',
  });
  // mark payout verified so registerRoute doesn't throw
  prov.payoutVerified = true;
  store.saveProvider(prov);
  return prov;
}

describe('InMemoryProviderStore extractor validation (#1951)', () => {
  describe('registerRoute', () => {
    it('accepts constant:1', () => {
      const store = makeStore();
      const p = registerProvider(store);
      expect(() =>
        store.registerRoute({
          providerId: p.providerId,
          pathPattern: '/a',
          method: 'POST',
          unit: 'call',
          priceStroops: 1,
          quantityExtractor: 'constant:1',
        }),
      ).not.toThrow();
    });

    it('accepts a valid JSONPath extractor', () => {
      const store = makeStore();
      const p = registerProvider(store);
      expect(() =>
        store.registerRoute({
          providerId: p.providerId,
          pathPattern: '/b',
          method: 'POST',
          unit: 'token',
          priceStroops: 1,
          maxBillableUnits: 100,
          quantityExtractor: 'json:usage.tokens',
        }),
      ).not.toThrow();
    });

    it('rejects an invalid extractor and does not persist the route', () => {
      const store = makeStore();
      const p = registerProvider(store);
      expect(() =>
        store.registerRoute({
          providerId: p.providerId,
          pathPattern: '/c',
          method: 'POST',
          unit: 'call',
          priceStroops: 1,
          quantityExtractor: 'constant:abc',
        }),
      ).toThrow(/invalid quantityExtractor/);
      // Nothing should have been stored.
      expect(store.listRoutes(p.providerId)).toHaveLength(0);
    });

    it('rejects arbitrary string extractors', () => {
      const store = makeStore();
      const p = registerProvider(store);
      expect(() =>
        store.registerRoute({
          providerId: p.providerId,
          pathPattern: '/d',
          method: 'POST',
          unit: 'call',
          priceStroops: 1,
          quantityExtractor: 'my_custom_extractor',
        }),
      ).toThrow(/invalid quantityExtractor/);
    });
  });

  describe('reviseRoute', () => {
    function setupRoute(store: InMemoryProviderStore, providerId: string) {
      return store.registerRoute({
        providerId,
        pathPattern: '/e',
        method: 'POST',
        unit: 'call',
        priceStroops: 1,
        quantityExtractor: 'constant:1',
      });
    }

    it('accepts a valid JSONPath when revising', () => {
      const store = makeStore();
      const p = registerProvider(store);
      const route = setupRoute(store, p.providerId);
      expect(() =>
        store.reviseRoute(p.providerId, route.routeId, {
          quantityExtractor: 'json:tokens',
          maxBillableUnits: 50,
          priceStroops: 2,
        }),
      ).not.toThrow();
    });

    it('rejects an invalid extractor when revising and leaves the route unchanged', () => {
      const store = makeStore();
      const p = registerProvider(store);
      const route = setupRoute(store, p.providerId);
      expect(() =>
        store.reviseRoute(p.providerId, route.routeId, {
          quantityExtractor: 'bad extractor',
          priceStroops: 2,
        }),
      ).toThrow(/invalid quantityExtractor/);
      // The stored route must still have the original extractor.
      const [stored] = store.listRoutes(p.providerId);
      expect(stored.quantityExtractor).toBe('constant:1');
    });
  });
});

// ── 3. HTTP integration tests ──────────────────────────────────────────────

describe('v3 gateway route registration extractor validation (HTTP, #1951)', () => {
  beforeEach(() => {
    process.env.ENABLE_TESTNET_ACTIONS = 'true';
    process.env.STELLAR_NETWORK = 'testnet';
    (global as any).fetch = jest.fn().mockResolvedValue({
      status: 200,
      headers: { get: () => 'application/json' },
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
      identity: 'provider-x',
      payoutAddress: kp.publicKey(),
      upstreamBaseUrl: 'https://provider.example',
      agreementTerms: 'tos:v1',
      mode: 'staging',
    });
    const { providerId, providerSecret } = reg.body.data as {
      providerId: string;
      providerSecret: string;
    };

    const challengeRes = await request(app)
      .post(`/api/v3/providers/${providerId}/payout-challenge`)
      .set('x-provider-key', providerSecret)
      .send({});
    const challenge = challengeRes.body.data.challenge as string;
    const signature = Buffer.from(kp.sign(Buffer.from(challenge))).toString('base64');
    await request(app)
      .post(`/api/v3/providers/${providerId}/payout-verify`)
      .set('x-provider-key', providerSecret)
      .send({ signature })
      .expect(200);

    return { providerId, providerSecret };
  }

  // --- POST /routes ---

  it('returns 201 for constant:1 extractor', async () => {
    const app = buildApp();
    const { providerId, providerSecret } = await onboardProvider(app);
    const res = await request(app)
      .post(`/api/v3/providers/${providerId}/routes`)
      .set('x-provider-key', providerSecret)
      .send({
        pathPattern: '/v1/chat',
        method: 'POST',
        unit: 'call',
        priceStroops: 1,
        quantityExtractor: 'constant:1',
      });
    expect(res.status).toBe(201);
  });

  it('returns 201 for a valid JSONPath extractor', async () => {
    const app = buildApp();
    const { providerId, providerSecret } = await onboardProvider(app);
    const res = await request(app)
      .post(`/api/v3/providers/${providerId}/routes`)
      .set('x-provider-key', providerSecret)
      .send({
        pathPattern: '/v1/embed',
        method: 'POST',
        unit: 'token',
        priceStroops: 1,
        maxBillableUnits: 1000,
        quantityExtractor: 'json:usage.total_tokens',
      });
    expect(res.status).toBe(201);
  });

  const badExtractors = [
    'constant:abc',
    'constant:',
    'tokens',
    '$.tokens[0]',
    '$.0bad',
    'my_extractor',
    'json:a..b',
    'json:a.b.',
  ];

  for (const extractor of badExtractors) {
    it(`returns 400 when registering with extractor "${extractor}"`, async () => {
      const app = buildApp();
      const { providerId, providerSecret } = await onboardProvider(app);
      const res = await request(app)
        .post(`/api/v3/providers/${providerId}/routes`)
        .set('x-provider-key', providerSecret)
        .send({
          pathPattern: '/v1/bad',
          method: 'POST',
          unit: 'call',
          priceStroops: 1,
          quantityExtractor: extractor,
        });
      expect(res.status).toBe(400);
    });
  }

  // --- PATCH /routes/:routeId ---

  it('returns 400 when revising to an invalid extractor', async () => {
    const app = buildApp();
    const { providerId, providerSecret } = await onboardProvider(app);

    const create = await request(app)
      .post(`/api/v3/providers/${providerId}/routes`)
      .set('x-provider-key', providerSecret)
      .send({
        pathPattern: '/v1/revise',
        method: 'POST',
        unit: 'call',
        priceStroops: 1,
        quantityExtractor: 'constant:1',
      })
      .expect(201);

    const routeId = create.body.data.routeId as string;

    const res = await request(app)
      .patch(`/api/v3/providers/${providerId}/routes/${routeId}`)
      .set('x-provider-key', providerSecret)
      .send({ quantityExtractor: 'constant:abc', priceStroops: 2 });

    expect(res.status).toBe(400);
  });

  it('returns 200 when revising to a valid JSONPath extractor', async () => {
    const app = buildApp();
    const { providerId, providerSecret } = await onboardProvider(app);

    const create = await request(app)
      .post(`/api/v3/providers/${providerId}/routes`)
      .set('x-provider-key', providerSecret)
      .send({
        pathPattern: '/v1/revise-ok',
        method: 'POST',
        unit: 'token',
        priceStroops: 1,
        maxBillableUnits: 100,
        quantityExtractor: 'constant:1',
      })
      .expect(201);

    const routeId = create.body.data.routeId as string;

    const res = await request(app)
      .patch(`/api/v3/providers/${providerId}/routes/${routeId}`)
      .set('x-provider-key', providerSecret)
      .send({
        quantityExtractor: 'json:usage.tokens',
        maxBillableUnits: 200,
        priceStroops: 2,
      });

    expect(res.status).toBe(200);
    expect(res.body.data.route.quantityExtractor).toBe('json:usage.tokens');
  });
});
