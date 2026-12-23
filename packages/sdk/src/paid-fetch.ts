import { BudgetAssetMismatchError, BudgetExceededError } from './errors';

export interface BudgetConfig {
  amount: bigint;
  asset: string;
}

/** Cost and asset quoted by a 402 `PAYMENT-REQUIRED` challenge. */
export interface PaymentChallenge {
  amount: bigint;
  asset: string;
}

export interface PaidFetchConfig {
  budget?: BudgetConfig;
  /** Custom fetch implementation (defaults to global fetch). */
  fetchImpl?: typeof fetch;
  /**
   * Produces the headers that authorise the retry of a 402 call. It is only
   * called after the challenge cost has been reserved against the budget.
   * Without it, a 402 is returned to the caller unpaid.
   */
  signPayment?: (
    challenge: PaymentChallenge,
  ) => Promise<Record<string, string>> | Record<string, string>;
  // ...existing config fields are preserved by the surrounding module
  [key: string]: unknown;
}

export interface Receipt {
  amount: bigint;
  asset: string;
}

export interface BudgetState {
  spent: bigint;
  /** Amount held for calls that are signed but not yet settled. */
  reserved: bigint;
  remaining: bigint;
  asset: string;
}

interface BudgetTracker {
  config: BudgetConfig;
  spent: bigint;
  reserved: bigint;
  /** Set when a receipt arrived in an asset the budget cannot meter. */
  halted: Receipt | undefined;
}

function createBudgetTracker(config: BudgetConfig): BudgetTracker {
  return { config, spent: 0n, reserved: 0n, halted: undefined };
}

/**
 * Reserve `challenge.amount` against the budget. Fully synchronous, so the
 * check and the reservation are one atomic step: parallel calls cannot all
 * pass the check against the same `spent` value.
 */
function reserve(tracker: BudgetTracker, challenge: PaymentChallenge): void {
  if (tracker.halted) {
    throw new BudgetAssetMismatchError(
      tracker.config.asset,
      tracker.halted.asset,
      'receipt',
    );
  }
  if (challenge.asset !== tracker.config.asset) {
    throw new BudgetAssetMismatchError(
      tracker.config.asset,
      challenge.asset,
      'challenge',
    );
  }
  if (tracker.spent + tracker.reserved + challenge.amount > tracker.config.amount) {
    throw new BudgetExceededError(
      tracker.config.amount,
      tracker.spent + tracker.reserved,
      challenge.amount,
      tracker.config.asset,
    );
  }
  tracker.reserved += challenge.amount;
}

function release(tracker: BudgetTracker, amount: bigint): void {
  tracker.reserved -= amount;
}

/** Replace a reservation with the actual charge from the receipt. */
function settle(tracker: BudgetTracker, reserved: bigint, receipt: Receipt | undefined): void {
  release(tracker, reserved);
  if (!receipt) {
    // No receipt: assume the quoted cost was charged rather than under-count.
    tracker.spent += reserved;
    return;
  }
  if (receipt.asset !== tracker.config.asset) {
    // Money moved in an asset we cannot meter. Stop all further paid calls.
    tracker.halted = receipt;
    throw new BudgetAssetMismatchError(tracker.config.asset, receipt.asset, 'receipt');
  }
  tracker.spent += receipt.amount;
}

export interface PaidFetch {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  getBudget(): BudgetState | undefined;
  resetBudget(): void;
}

export function createPaidFetch(config: PaidFetchConfig): PaidFetch {
  const tracker = config.budget ? createBudgetTracker(config.budget) : undefined;
  const fetchImpl = config.fetchImpl ?? fetch;

  const paidFetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const response = await fetchImpl(input, init);

    if (!tracker || response.status !== 402 || !config.signPayment) {
      return response;
    }

    // The expected cost comes from the challenge itself, never from config.
    const challenge = parseChallenge(response);
    if (!challenge) {
      return response;
    }

    reserve(tracker, challenge);

    let retry: Response;
    try {
      const headers = new Headers(init?.headers);
      const signed = await config.signPayment(challenge);
      for (const [name, value] of Object.entries(signed)) {
        headers.set(name, value);
      }
      retry = await fetchImpl(input, { ...init, headers });
    } catch (error) {
      release(tracker, challenge.amount);
      throw error;
    }

    if (retry.status === 402 || !retry.ok) {
      // Not settled: nothing was charged.
      release(tracker, challenge.amount);
      return retry;
    }

    settle(tracker, challenge.amount, extractReceipt(retry));
    return retry;
  }) as PaidFetch;

  paidFetch.getBudget = (): BudgetState | undefined => {
    if (!tracker) {
      return undefined;
    }
    return {
      spent: tracker.spent,
      reserved: tracker.reserved,
      remaining: tracker.config.amount - tracker.spent - tracker.reserved,
      asset: tracker.config.asset,
    };
  };

  paidFetch.resetBudget = (): void => {
    if (tracker) {
      tracker.spent = 0n;
      tracker.halted = undefined;
    }
  };

  return paidFetch;
}

const UINT_PATTERN = /^\d+$/;

function decodeBase64Json(value: string): unknown {
  const binary = atob(value);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** Read the quoted cost from the 402 `PAYMENT-REQUIRED` header, or undefined if unusable. */
function parseChallenge(response: Response): PaymentChallenge | undefined {
  const header = response.headers.get('PAYMENT-REQUIRED');
  if (!header) {
    return undefined;
  }
  try {
    const parsed = decodeBase64Json(header) as {
      amount?: unknown;
      settlementAsset?: unknown;
      accepts?: Array<{ amount?: unknown; asset?: unknown }>;
    };
    const accepted = parsed.accepts?.[0];
    const amount = accepted ? accepted.amount : parsed.amount;
    const asset = accepted ? accepted.asset : parsed.settlementAsset;
    if (
      typeof amount !== 'string' ||
      !UINT_PATTERN.test(amount) ||
      typeof asset !== 'string' ||
      asset.length === 0
    ) {
      return undefined;
    }
    const cost = BigInt(amount);
    return cost > 0n ? { amount: cost, asset } : undefined;
  } catch {
    return undefined;
  }
}

function extractReceipt(response: Response): Receipt | undefined {
  const header = response.headers.get('x-payment-receipt');
  if (!header) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(header) as { amount?: string; asset?: string };
    if (parsed.amount === undefined || parsed.asset === undefined) {
      return undefined;
    }
    return { amount: BigInt(parsed.amount), asset: parsed.asset };
  } catch {
    return undefined;
  }
}
