import { describe, expect, it } from 'vitest';
import { BudgetAssetMismatchError, BudgetExceededError } from './errors';
import { createPaidFetch } from './paid-fetch';

const enc = (value: unknown): string => btoa(JSON.stringify(value));
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function challengeResponse(amount: string, asset: string): Response {
  return new Response('pay', {
    status: 402,
    headers: { 'PAYMENT-REQUIRED': enc({ accepts: [{ amount, asset }] }) },
  });
}

function paidResponse(amount: string, asset: string): Response {
  return new Response('ok', {
    status: 200,
    headers: { 'x-payment-receipt': JSON.stringify({ amount, asset }) },
  });
}

/** Mock gateway: 402 without a signature, a receipt once the retry is signed. */
function gateway(cost: string, challengeAsset: string, receiptAsset = challengeAsset) {
  return (async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    await tick();
    const signed = new Headers(init?.headers).has('PAYMENT-SIGNATURE');
    return signed ? paidResponse(cost, receiptAsset) : challengeResponse(cost, challengeAsset);
  }) as typeof fetch;
}

const signPayment = async (): Promise<Record<string, string>> => {
  await tick();
  return { 'PAYMENT-SIGNATURE': 'sig' };
};

describe('createPaidFetch budget', () => {
  it('never exceeds the budget with 50 parallel calls', async () => {
    const paid = createPaidFetch({
      budget: { amount: 1000n, asset: 'USDC' },
      fetchImpl: gateway('100', 'USDC'),
      signPayment,
    });

    let maxCommitted = 0n;
    const sample = setInterval(() => {
      const b = paid.getBudget()!;
      const committed = b.spent + b.reserved;
      if (committed > maxCommitted) maxCommitted = committed;
    }, 0);

    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => paid('https://api.test/x')),
    );
    clearInterval(sample);

    const ok = results.filter((r) => r.status === 'fulfilled' && (r.value as Response).status === 200);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(10);
    expect(rejected).toHaveLength(40);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(BudgetExceededError);
    }
    expect(maxCommitted <= 1000n).toBe(true);
    expect(paid.getBudget()).toEqual({ spent: 1000n, reserved: 0n, remaining: 0n, asset: 'USDC' });
  });

  it('takes the expected cost from the challenge, not from config.amount', async () => {
    const paid = createPaidFetch({
      budget: { amount: 50n, asset: 'USDC' },
      amount: 1n, // ignored: a misleading config value must not bypass the check
      fetchImpl: gateway('100', 'USDC'),
      signPayment,
    });
    await expect(paid('https://api.test/x')).rejects.toBeInstanceOf(BudgetExceededError);
    expect(paid.getBudget()?.spent).toBe(0n);
  });

  it('does not sign when the reservation is rejected', async () => {
    let signed = 0;
    const paid = createPaidFetch({
      budget: { amount: 50n, asset: 'USDC' },
      fetchImpl: gateway('100', 'USDC'),
      signPayment: async () => {
        signed += 1;
        return { 'PAYMENT-SIGNATURE': 'sig' };
      },
    });
    await expect(paid('https://api.test/x')).rejects.toBeInstanceOf(BudgetExceededError);
    expect(signed).toBe(0);
  });

  it('rejects a challenge in another asset', async () => {
    const paid = createPaidFetch({
      budget: { amount: 1000n, asset: 'USDC' },
      fetchImpl: gateway('10', 'XLM'),
      signPayment,
    });
    await expect(paid('https://api.test/x')).rejects.toBeInstanceOf(BudgetAssetMismatchError);
    expect(paid.getBudget()?.reserved).toBe(0n);
  });

  it('fails closed on a receipt in another asset and blocks later paid calls', async () => {
    const paid = createPaidFetch({
      budget: { amount: 1000n, asset: 'USDC' },
      fetchImpl: gateway('10', 'USDC', 'XLM'),
      signPayment,
    });
    await expect(paid('https://api.test/x')).rejects.toMatchObject({ stage: 'receipt' });
    expect(paid.getBudget()?.reserved).toBe(0n);
    await expect(paid('https://api.test/x')).rejects.toBeInstanceOf(BudgetAssetMismatchError);
    paid.resetBudget();
    await expect(paid('https://api.test/x')).rejects.toMatchObject({ stage: 'receipt' });
  });

  it('settles the reservation against the actual receipt amount', async () => {
    const fetchImpl = (async (_i: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).has('PAYMENT-SIGNATURE')
        ? paidResponse('60', 'USDC')
        : challengeResponse('100', 'USDC')) as typeof fetch;
    const paid = createPaidFetch({ budget: { amount: 1000n, asset: 'USDC' }, fetchImpl, signPayment });
    await paid('https://api.test/x');
    expect(paid.getBudget()).toEqual({ spent: 60n, reserved: 0n, remaining: 940n, asset: 'USDC' });
  });

  it('releases the reservation when the paid retry fails', async () => {
    let calls = 0;
    const fetchImpl = (async (_i: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (new Headers(init?.headers).has('PAYMENT-SIGNATURE')) throw new Error('network down');
      return challengeResponse('100', 'USDC');
    }) as typeof fetch;
    const paid = createPaidFetch({ budget: { amount: 1000n, asset: 'USDC' }, fetchImpl, signPayment });
    await expect(paid('https://api.test/x')).rejects.toThrow('network down');
    expect(calls).toBe(2);
    expect(paid.getBudget()).toEqual({ spent: 0n, reserved: 0n, remaining: 1000n, asset: 'USDC' });
  });

  it('returns an unusable challenge unpaid', async () => {
    const fetchImpl = (async () =>
      new Response('pay', { status: 402, headers: { 'PAYMENT-REQUIRED': enc({ accepts: [{ amount: '-5', asset: 'USDC' }] }) } })) as typeof fetch;
    const paid = createPaidFetch({ budget: { amount: 1000n, asset: 'USDC' }, fetchImpl, signPayment });
    expect((await paid('https://api.test/x')).status).toBe(402);
  });
});
