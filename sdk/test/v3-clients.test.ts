import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  verifyReceipts,
  exportReceiptBundle,
  importReceiptBundle,
  PrincipalClient,
  ProviderClient,
  createAgentSession,
  createPaidFetch,
  AuthError,
  GatewayError,
  type Receipt,
  type ReceiptBundleManifest,
} from '../src/index';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeReceipt(index: number): Receipt {
  return {
    id: `rcpt_${index}`,
    channelId: 'chan_bench',
    amount: 100,
    currency: 'USD',
    timestamp: 1_700_000_000 + index,
    signature: `sig_${index}`,
    payload: { index },
  };
}

function makeReceipts(count: number): Receipt[] {
  return Array.from({ length: count }, (_, i) => makeReceipt(i));
}

// Documented time budget for verifying 10k receipts (see docs/receipts.md).
const BATCH_VERIFY_BUDGET_MS = 5_000;

// ---------------------------------------------------------------------------
// #1799 — Receipt bundles: batch verification and export
// ---------------------------------------------------------------------------

describe('verifyReceipts (batch verification)', () => {
  it('verifies 10k receipts within the documented time budget and reuses the key cache', async () => {
    const receipts = makeReceipts(10_000);
    const fetchKey = vi.fn(async () => ({ keyId: 'key_1', publicKey: 'pub' }));

    const start = performance.now();
    const results = await verifyReceipts(receipts, {
      gatewayUrl: 'https://gateway.test',
      fetchKey,
    });
    const elapsed = performance.now() - start;

    expect(results).toHaveLength(10_000);
    expect(results.every((r) => r.valid)).toBe(true);
    expect(elapsed).toBeLessThan(BATCH_VERIFY_BUDGET_MS);

    // Provider keys must be cached: fetched once, not once per receipt.
    expect(fetchKey).toHaveBeenCalledTimes(1);
  });

  it('reports per-item results including invalid receipts', async () => {
    const receipts = [makeReceipt(0), { ...makeReceipt(1), signature: 'bad' }];
    const results = await verifyReceipts(receipts, {
      gatewayUrl: 'https://gateway.test',
      fetchKey: async () => ({ keyId: 'key_1', publicKey: 'pub' }),
    });

    expect(results).toHaveLength(2);
    expect(results[0].valid).toBe(true);
    expect(results[1].valid).toBe(false);
    expect(results[1].error).toBeDefined();
  });
});

describe('receipt bundle export/import', () => {
  it('round-trips a bundle and reconciles totals to the channel final state', async () => {
    const receipts = makeReceipts(25);
    const channelFinalState = {
      channelId: 'chan_bench',
      finalState: 'settled',
      totalAmount: receipts.reduce((sum, r) => sum + r.amount, 0),
      receiptCount: receipts.length,
    };

    const exported = await exportReceiptBundle(receipts, {
      channelId: channelFinalState.channelId,
      finalState: channelFinalState.finalState,
    });

    // Bundle is JSONL plus a manifest.
    expect(typeof exported.jsonl).toBe('string');
    expect(exported.jsonl.trim().split('\n')).toHaveLength(receipts.length);
    expect(exported.manifest.channelId).toBe(channelFinalState.channelId);
    expect(exported.manifest.finalState).toBe(channelFinalState.finalState);
    expect(exported.manifest.totals.amount).toBe(channelFinalState.totalAmount);
    expect(exported.manifest.totals.count).toBe(channelFinalState.receiptCount);

    const imported = await importReceiptBundle(exported);
    expect(imported.receipts).toHaveLength(receipts.length);
    expect(imported.manifest).toEqual(exported.manifest);

    // Totals reconcile to the channel's final state.
    const importedTotal = imported.receipts.reduce((sum, r) => sum + r.amount, 0);
    expect(importedTotal).toBe(channelFinalState.totalAmount);
    expect(imported.manifest.totals.amount).toBe(channelFinalState.totalAmount);
    expect(imported.manifest.totals.count).toBe(channelFinalState.receiptCount);
  });

  it('rejects a bundle whose manifest totals do not match its receipts', async () => {
    const receipts = makeReceipts(3);
    const exported = await exportReceiptBundle(receipts, {
      channelId: 'chan_bench',
      finalState: 'settled',
    });

    const tampered: ReceiptBundleManifest = {
      ...exported.manifest,
      totals: { ...exported.manifest.totals, amount: exported.manifest.totals.amount + 1 },
    };

    await expect(
      importReceiptBundle({ jsonl: exported.jsonl, manifest: tampered }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// #1802 — PrincipalClient
// ---------------------------------------------------------------------------

describe('PrincipalClient', () => {
  it('registers an agent, sets a cap, makes a paid call, revokes, and rejects the next call', async () => {
    const revoked = new Set<string>();
    const caps = new Map<string, number>();

    const gateway = {
      registerAgent: vi.fn(async (agent) => ({ ...agent, status: 'active' })),
      setScope: vi.fn(async () => ({ ok: true })),
      setCap: vi.fn(async (agentId: string, cap: number) => {
        caps.set(agentId, cap);
        return { ok: true };
      }),
      revokeAgent: vi.fn(async (agentId: string) => {
        revoked.add(agentId);
        return { ok: true };
      }),
      listAgents: vi.fn(async () => []),
      getCapUsage: vi.fn(async (agentId: string) => ({
        agentId,
        cap: caps.get(agentId) ?? 0,
        used: 0,
      })),
      paidCall: vi.fn(async (agentId: string) => {
        if (revoked.has(agentId)) {
          throw new AuthError('Agent has been revoked');
        }
        return { ok: true, charged: 10 };
      }),
    };

    const client = new PrincipalClient({
      gatewayUrl: 'https://gateway.test',
      credentials: { principalId: 'principal_1', apiKey: 'test-api-key' },
      transport: gateway,
    });

    const agent = await client.registerAgent({
      name: 'ci-worker',
      scopes: ['payments:call'],
    });
    expect(agent.status).toBe('active');

    await client.setScope(agent.id, ['payments:call']);
    await client.setCap(agent.id, 1000);

    const usage = await client.getCapUsage(agent.id);
    expect(usage.cap).toBe(1000);

    const paid = await gateway.paidCall(agent.id);
    expect(paid.ok).toBe(true);

    await client.revokeAgent(agent.id);

    await expect(gateway.paidCall(agent.id)).rejects.toBeInstanceOf(AuthError);
  });

  it('validates scopes locally before submitting', async () => {
    const gateway = {
      registerAgent: vi.fn(),
      setScope: vi.fn(),
      setCap: vi.fn(),
      revokeAgent: vi.fn(),
      listAgents: vi.fn(),
      getCapUsage: vi.fn(),
    };

    const client = new PrincipalClient({
      gatewayUrl: 'https://gateway.test',
      credentials: { principalId: 'principal_1', apiKey: 'test-api-key' },
      transport: gateway,
    });

    await expect(client.setScope('agent_1', ['not-a-real-scope'])).rejects.toThrow();
    expect(gateway.setScope).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #1803 — ProviderClient
// ---------------------------------------------------------------------------

describe('ProviderClient', () => {
  it('pushes a rate card and reads it back', async () => {
    const rateCards = new Map<string, unknown>();

    const gateway = {
      listRoutes: vi.fn(async () => ({ routes: [], nextCursor: undefined })),
      upsertRoute: vi.fn(async (route) => route),
      setRateCard: vi.fn(async (routeId: string, card: unknown) => {
        rateCards.set(routeId, card);
        return { ok: true };
      }),
      getRateCard: vi.fn(async (routeId: string) => rateCards.get(routeId)),
      getRevenue: vi.fn(async () => ({ total: 0, currency: 'USD' })),
      getPayouts: vi.fn(async () => ({ payouts: [], nextCursor: undefined })),
    };

    const client = new ProviderClient({
      gatewayUrl: 'https://gateway.test',
      credentials: { providerId: 'provider_1', apiKey: 'test-api-key' },
      transport: gateway,
    });

    const card = {
      routeId: 'route_1',
      currency: 'USD',
      rates: [{ model: 'gpt-x', inputPer1k: 1, outputPer1k: 2 }],
    };

    await client.setRateCard('route_1', card);
    const readBack = await gateway.getRateCard('route_1');
    expect(readBack).toEqual(card);
  });

  it('maps gateway taxonomy errors to typed errors', async () => {
    const cases: Array<[number, string, new (...args: any[]) => Error]> = [
      [400, 'invalid_request', GatewayError],
      [401, 'unauthorized', AuthError],
      [403, 'forbidden', GatewayError],
      [404, 'not_found', GatewayError],
      [409, 'conflict', GatewayError],
      [429, 'rate_limited', GatewayError],
      [500, 'internal', GatewayError],
    ];

    for (const [status, code, ErrorClass] of cases) {
      const gateway = {
        listRoutes: vi.fn(async () => {
          const err: any = new Error(code);
          err.status = status;
          err.code = code;
          throw err;
        }),
        upsertRoute: vi.fn(),
        setRateCard: vi.fn(),
        getRevenue: vi.fn(),
        getPayouts: vi.fn(),
      };

      const client = new ProviderClient({
        gatewayUrl: 'https://gateway.test',
        credentials: { providerId: 'provider_1', apiKey: 'test-api-key' },
        transport: gateway,
      });

      await expect(client.listRoutes()).rejects.toBeInstanceOf(ErrorClass);
    }
  });

  it('supports pagination when listing routes', async () => {
    const gateway = {
      listRoutes: vi
        .fn()
        .mockResolvedValueOnce({ routes: [{ id: 'r1' }], nextCursor: 'cursor_2' })
        .mockResolvedValueOnce({ routes: [{ id: 'r2' }], nextCursor: undefined }),
      upsertRoute: vi.fn(),
      setRateCard: vi.fn(),
      getRevenue: vi.fn(),
      getPayouts: vi.fn(),
    };

    const client = new ProviderClient({
      gatewayUrl: 'https://gateway.test',
      credentials: { providerId: 'provider_1', apiKey: 'test-api-key' },
      transport: gateway,
    });

    const all: Array<{ id: string }> = [];
    for await (const route of client.listRoutes()) {
      all.push(route);
    }

    expect(all.map((r) => r.id)).toEqual(['r1', 'r2']);
    expect(gateway.listRoutes).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// #1808 — Agent session helper
// ---------------------------------------------------------------------------

describe('createAgentSession', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes before expiry with no failed calls during a soak test', async () => {
    let issued = 0;
    const gateway = {
      getChallenge: vi.fn(async () => ({ challenge: `challenge_${issued}` })),
      exchangeSession: vi.fn(async () => {
        issued += 1;
        return {
          token: `session_${issued}`,
          expiresAt: Date.now() + 60_000,
        };
      }),
    };

    const signer = {
      sign: vi.fn(async (challenge: string) => `signed:${challenge}`),
    };

    const session = await createAgentSession({
      signer,
      gatewayUrl: 'https://gateway.test',
      transport: gateway,
    });

    const paidFetch = createPaidFetch({
      session,
      transport: {
        fetch: vi.fn(async () => ({ status: 200, body: { ok: true } })),
      },
    });

    // Soak: advance time across several expiry windows, making calls throughout.
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      const res = await paidFetch('https://gateway.test/paid');
      expect(res.status).toBe(200);
    }

    // Session refreshed multiple times, never expired mid-call.
    expect(gateway.exchangeSession.mock.calls.length).toBeGreaterThan(1);
    expect(gateway.getChallenge).toHaveBeenCalled();
  });

  it('produces a typed AuthError for an expired session', async () => {
    const gateway = {
      getChallenge: vi.fn(async () => ({ challenge: 'c' })),
      exchangeSession: vi.fn(async () => ({
        token: 'session_1',
        expiresAt: Date.now() + 1_000,
      })),
    };

    const signer = { sign: vi.fn(async () => 'sig') };

    const session = await createAgentSession({
      signer,
      gatewayUrl: 'https://gateway.test',
      transport: gateway,
    });

    await vi.advanceTimersByTimeAsync(5_000);

    await expect(session.getToken()).rejects.toBeInstanceOf(AuthError);
  });

  it('produces a typed AuthError for a revoked session', async () => {
    const gateway = {
      getChallenge: vi.fn(async () => ({ challenge: 'c' })),
      exchangeSession: vi.fn(async () => ({
        token: 'session_1',
        expiresAt: Date.now() + 60_000,
      })),
      revokeSession: vi.fn(async () => ({ ok: true })),
    };

    const signer = { sign: vi.fn(async () => 'sig') };

    const session = await createAgentSession({
      signer,
      gatewayUrl: 'https://gateway.test',
      transport: gateway,
    });

    await gateway.revokeSession();

    await expect(session.getToken()).rejects.toBeInstanceOf(AuthError);
  });
});