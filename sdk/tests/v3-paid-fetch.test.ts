import { describe, it, expect, beforeEach, jest } from "@jest/globals";
import { generateKeyPairSync, sign as signChallenge } from "node:crypto";
import { createPaidFetch } from "../src/v3/paid-fetch.js";

describe("createPaidFetch", () => {
  const gatewayKeys = generateKeyPairSync("ed25519");
  const gatewayPublicKey = gatewayKeys.publicKey.export({ type: "spki", format: "pem" }).toString();

  const canonicalize = (value: unknown): string => {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalize(entry)}`).join(",")}}`;
  };

  const signedChallenge = <T extends Record<string, unknown>>(challenge: T): T & { signature: string } => ({
    ...challenge,
    signature: signChallenge(null, Buffer.from(canonicalize(challenge)), gatewayKeys.privateKey).toString("base64"),
  });

  const makeConfig = (overrides: Record<string, unknown> = {}) => ({
    spendingKey:
      "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIBiY8Kz3L5vF9xH2Q1nR8Y7Kz3L5vF9xH2Q1nR8Y7Kz3L\n-----END PRIVATE KEY-----",
    gatewayPublicKey,
    ...overrides,
  });

  it("throws when neither spendingKey nor sign is provided", () => {
    expect(() => createPaidFetch({})).toThrow(
      /Either `spendingKey` or `sign` must be provided/,
    );
  });

  it("throws when spendingKey is used in a browser environment", () => {
    const originalWindow = globalThis.window;
    // @ts-expect-error – simulate browser environment
    globalThis.window = {};
    try {
      expect(() =>
        createPaidFetch({ spendingKey: "raw-key" }),
      ).toThrow(/Spending keys should not be stored in the browser/);
    } finally {
      // @ts-expect-error – restore
      globalThis.window = originalWindow;
    }
  });

  it("returns a fetch-compatible function", () => {
    const fetch = createPaidFetch(makeConfig());
    expect(typeof fetch).toBe("function");
  });

  it("passes through normal (non-402) responses unchanged", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const fetch = createPaidFetch({ ...makeConfig(), fetchImpl });
    const response = await fetch("https://example.com/data");

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.receipt).toBeUndefined();
  });

  it("handles a 402 challenge and retries with PAYMENT-SIGNATURE header", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn(async (_input: RequestInfo, init?: RequestInit) => {
      callCount++;
      if (callCount === 1) {
        const paymentRequired = signedChallenge({
          x402Version: 2,
          accepts: [
            {
              scheme: "exact",
              network: "eip155:84532",
              amount: "1000",
              asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
              payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
              maxTimeoutSeconds: 60,
            },
          ],
        });
        return new Response(
          JSON.stringify({ code: "GATEWAY_CHANNEL_EXHAUSTED" }),
          {
            status: 402,
            headers: {
              "content-type": "application/json",
              "PAYMENT-REQUIRED": btoa(JSON.stringify(paymentRequired)),
            },
          },
        );
      }
      // Second call — verify PAYMENT-SIGNATURE header is present
      const headers = new Headers(init?.headers);
      const paymentSignature = headers.get("PAYMENT-SIGNATURE");
      expect(paymentSignature).toBeTruthy();

      const parsed = JSON.parse(atob(paymentSignature!));
      expect(parsed.x402Version).toBe(2);
      expect(parsed.accepted).toBeDefined();
      expect(parsed.payload).toBeDefined();
      expect(parsed.payload.signature).toBeTruthy();

      // Return a successful response with PAYMENT-RESPONSE header
      return new Response(
        JSON.stringify({ charged: true }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "PAYMENT-RESPONSE": btoa(
              JSON.stringify({
                success: true,
                transaction: "0xabc123",
                network: "eip155:84532",
              }),
            ),
          },
        },
      );
    });

    // Use a sign function so we don't depend on node:crypto in tests
    const sign = jest.fn((payload: string) => {
      return `sig-${Buffer.from(payload).toString("hex")}`;
    });

    const fetch = createPaidFetch({
      ...makeConfig(),
      fetchImpl,
      sign,
    });

    const response = await fetch("https://example.com/pay", {
      method: "POST",
      body: JSON.stringify({ amount: 100 }),
    });

    expect(response.status).toBe(200);
    expect(response.receipt).toBeDefined();
    expect(response.receipt?.success).toBe(true);
    expect(response.receipt?.transaction).toBe("0xabc123");
    expect(response.receipt?.network).toBe("eip155:84532");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("returns 402 response as-is when PAYMENT-REQUIRED header is missing", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: "payment required" }), {
        status: 402,
        headers: { "content-type": "application/json" },
      }),
    );

    const fetch = createPaidFetch({ ...makeConfig(), fetchImpl });
    const response = await fetch("https://example.com/pay");

    expect(response.status).toBe(402);
    expect(response.receipt).toBeUndefined();
  });

  it("returns 402 response as-is when no accepts are present", async () => {
    const challenge = signedChallenge({ x402Version: 2, accepts: [] });
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ code: "GATEWAY_CHANNEL_EXHAUSTED" }),
        {
          status: 402,
          headers: {
            "content-type": "application/json",
            "PAYMENT-REQUIRED": btoa(
              JSON.stringify(challenge),
            ),
          },
        },
      ),
    );

    const fetch = createPaidFetch({ ...makeConfig(), fetchImpl });
    const response = await fetch("https://example.com/pay");

    expect(response.status).toBe(402);
    expect(response.receipt).toBeUndefined();
  });

  it("verifies a signed channel-state challenge and does not sign unsupported payloads", async () => {
    const challenge = signedChallenge({
      challengeId: "challenge-1",
      scheme: "channel-state",
      chain: "stellar:testnet",
      contract: "C_CONFIGURED_CONTRACT",
      channelAddress: "G_PROVIDER_CHANNEL",
      settlementAsset: "USDC:STELLAR",
      amount: "10",
      rate: "1",
      nonce: "nonce-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const fetchImpl = jest.fn().mockResolvedValue(new Response("payment required", {
      status: 402,
      headers: { "PAYMENT-REQUIRED": btoa(JSON.stringify(challenge)) },
    }));
    const sign = jest.fn(() => "signature");
    const fetch = createPaidFetch({ ...makeConfig(), fetchImpl, sign });
    const response = await fetch("https://example.com/pay");

    expect(response.status).toBe(402);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
  });

  it("propagates idempotency-key header through retry", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn(async (_input: RequestInfo, init?: RequestInit) => {
      callCount++;
      const headers = new Headers(init?.headers);
      const idempotencyKey = headers.get("idempotency-key");

      if (callCount === 1) {
        const paymentRequired = signedChallenge({
          x402Version: 2,
          accepts: [
            {
              scheme: "exact",
              network: "eip155:84532",
              amount: "1000",
              asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
              payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
              maxTimeoutSeconds: 60,
            },
          ],
        });
        return new Response(
          JSON.stringify({ code: "GATEWAY_CHANNEL_EXHAUSTED" }),
          {
            status: 402,
            headers: {
              "content-type": "application/json",
              "PAYMENT-REQUIRED": btoa(JSON.stringify(paymentRequired)),
            },
          },
        );
      }

      // Verify idempotency-key is preserved on retry
      expect(idempotencyKey).toBeTruthy();

      return new Response(
        JSON.stringify({ charged: true }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "PAYMENT-RESPONSE": btoa(
              JSON.stringify({ success: true, transaction: "0xdef456" }),
            ),
          },
        },
      );
    });

    const sign = jest.fn(() => "test-signature");

    const fetch = createPaidFetch({
      ...makeConfig(),
      fetchImpl,
      sign,
    });

    const response = await fetch("https://example.com/pay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "my-key-123",
      },
      body: JSON.stringify({ amount: 100 }),
    });

    expect(response.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("extracts no receipt when PAYMENT-RESPONSE header is absent on retry", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn(async (_input: RequestInfo, init?: RequestInit) => {
      callCount++;
      if (callCount === 1) {
        const paymentRequired = signedChallenge({
          x402Version: 2,
          accepts: [
            {
              scheme: "exact",
              network: "eip155:84532",
              amount: "1000",
              asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
              payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
              maxTimeoutSeconds: 60,
            },
          ],
        });
        return new Response(
          JSON.stringify({ code: "GATEWAY_CHANNEL_EXHAUSTED" }),
          {
            status: 402,
            headers: {
              "content-type": "application/json",
              "PAYMENT-REQUIRED": btoa(JSON.stringify(paymentRequired)),
            },
          },
        );
      }

      // Retry succeeds but has no PAYMENT-RESPONSE header
      return new Response(JSON.stringify({ charged: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const sign = jest.fn(() => "test-signature");

    const fetch = createPaidFetch({
      ...makeConfig(),
      fetchImpl,
      sign,
    });

    const response = await fetch("https://example.com/pay", {
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(response.receipt).toBeUndefined();
  });

  it("handles malformed PAYMENT-RESPONSE header gracefully", async () => {
    let callCount = 0;
    const fetchImpl = jest.fn(async (_input: RequestInfo, init?: RequestInit) => {
      callCount++;
      if (callCount === 1) {
        const paymentRequired = signedChallenge({
          x402Version: 2,
          accepts: [
            {
              scheme: "exact",
              network: "eip155:84532",
              amount: "1000",
              asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
              payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
              maxTimeoutSeconds: 60,
            },
          ],
        });
        return new Response(
          JSON.stringify({ code: "GATEWAY_CHANNEL_EXHAUSTED" }),
          {
            status: 402,
            headers: {
              "content-type": "application/json",
              "PAYMENT-REQUIRED": btoa(JSON.stringify(paymentRequired)),
            },
          },
        );
      }

      // Retry with malformed PAYMENT-RESPONSE header
      return new Response(JSON.stringify({ charged: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "PAYMENT-RESPONSE": "not-valid-base64!!!",
        },
      });
    });

    const sign = jest.fn(() => "test-signature");

    const fetch = createPaidFetch({
      ...makeConfig(),
      fetchImpl,
      sign,
    });

    const response = await fetch("https://example.com/pay", {
      method: "POST",
    });

    expect(response.status).toBe(200);
    expect(response.receipt).toBeUndefined();
  });

  it("does not retry on 402 if retry also returns 402 (infinite loop protection)", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ code: "GATEWAY_CHANNEL_EXHAUSTED" }),
        {
          status: 402,
          headers: {
            "content-type": "application/json",
            "PAYMENT-REQUIRED": btoa(
              JSON.stringify(signedChallenge({
                x402Version: 2,
                accepts: [
                  {
                    scheme: "exact",
                    network: "eip155:84532",
                    amount: "1000",
                    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
                    payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
                    maxTimeoutSeconds: 60,
                  },
                ],
              })),
            ),
          },
        },
      ),
    );

    const sign = jest.fn(() => "test-signature");

    const fetch = createPaidFetch({
      ...makeConfig(),
      fetchImpl,
      sign,
    });

    const response = await fetch("https://example.com/pay", {
      method: "POST",
    });

    expect(response.status).toBe(402);
    expect(fetchImpl).toHaveBeenCalledTimes(2); // First call + one retry
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it("does not sign or retry when a PAYMENT-REQUIRED challenge is modified after signing", async () => {
    const challenge = signedChallenge({
      x402Version: 2,
      accepts: [{
        scheme: "exact",
        network: "eip155:84532",
        amount: "1000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      }],
    });
    challenge.accepts[0]!.payTo = "0xattacker";

    const fetchImpl = jest.fn().mockResolvedValue(new Response("payment required", {
      status: 402,
      headers: { "PAYMENT-REQUIRED": btoa(JSON.stringify(challenge)) },
    }));
    const sign = jest.fn(() => "signature");
    const fetch = createPaidFetch({ ...makeConfig(), fetchImpl, sign });
    const response = await fetch("https://example.com/pay");

    expect(response.status).toBe(402);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
  });

  it("does not sign a challenge when no trusted gateway key is configured", async () => {
    const challenge = signedChallenge({ x402Version: 2, accepts: [{ scheme: "exact" }] });
    const fetchImpl = jest.fn().mockResolvedValue(new Response("payment required", {
      status: 402,
      headers: { "PAYMENT-REQUIRED": btoa(JSON.stringify(challenge)) },
    }));
    const sign = jest.fn(() => "signature");
    const fetch = createPaidFetch({ ...makeConfig(), gatewayPublicKey: "", fetchImpl, sign });
    const response = await fetch("https://example.com/pay");

    expect(response.status).toBe(402);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sign).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Budget enforcement tests (issue #1988)
// ─────────────────────────────────────────────────────────────────────────────

/** Build a minimal mock gateway that sends a 402, then accepts a signed retry. */
function makeMockGateway(opts: {
  amount: string;
  successReceipt?: { success: boolean; transaction?: string; network?: string };
}) {
  let callCount = 0;
  return jest.fn(async (_input: RequestInfo, init?: RequestInit) => {
    callCount++;
    if (callCount === 1) {
      const paymentRequired = {
        x402Version: 2,
        accepts: [
          {
            scheme: "exact",
            network: "eip155:84532",
            amount: opts.amount,
            asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
            payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
            maxTimeoutSeconds: 60,
          },
        ],
      };
      return new Response(JSON.stringify({ code: "GATEWAY_CHANNEL_EXHAUSTED" }), {
        status: 402,
        headers: {
          "content-type": "application/json",
          "PAYMENT-REQUIRED": btoa(JSON.stringify(paymentRequired)),
        },
      });
    }

    const responseHeaders: Record<string, string> = {
      "content-type": "application/json",
    };
    if (opts.successReceipt) {
      responseHeaders["PAYMENT-RESPONSE"] = btoa(
        JSON.stringify(opts.successReceipt),
      );
    }
    return new Response(JSON.stringify({ charged: true }), {
      status: 200,
      headers: responseHeaders,
    });
  });
}

describe("createPaidFetch – budget enforcement", () => {
  const sign = jest.fn(() => "test-signature");
  const baseConfig = { sign };

  beforeEach(() => {
    sign.mockClear();
  });

  it("throws BudgetExceededError before signing when payment would exceed budget", async () => {
    // budget = 500 minor units, request = 1000 → should throw immediately
    const fetchImpl = makeMockGateway({ amount: "1000" });

    const paidFetch = createPaidFetch({
      ...baseConfig,
      fetchImpl,
      budget: 500n,
    });

    await expect(paidFetch("https://api.example.com/resource")).rejects.toMatchObject({
      name: "BudgetExceededError",
      requested: 1000n,
      spent: 0n,
      budget: 500n,
    });

    // The sign function must NOT have been called — the check fires before signing.
    expect(sign).not.toHaveBeenCalled();
    // Only the initial request should have been made; no retry.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("allows a payment that exactly meets the budget", async () => {
    const fetchImpl = makeMockGateway({
      amount: "500",
      successReceipt: { success: true, transaction: "0xaaa", network: "eip155:84532" },
    });

    const paidFetch = createPaidFetch({
      ...baseConfig,
      fetchImpl,
      budget: 500n,
    });

    const response = await paidFetch("https://api.example.com/resource");
    expect(response.status).toBe(200);
    expect(response.receipt?.success).toBe(true);
  });

  it("accumulates spend across calls and blocks when cumulative total exceeds budget", async () => {
    // Each call costs 300. Budget is 500, so second call should be blocked.
    const receipt = { success: true, transaction: "0xbbb", network: "eip155:84532" };

    // Build the paidFetch instance with an updatable fetchImpl reference so we
    // can swap in a fresh mock for the second call while keeping the same
    // budget counter.
    let currentFetchImpl = makeMockGateway({ amount: "300", successReceipt: receipt });
    const proxyFetch: typeof fetch = (input, init) => currentFetchImpl(input, init);

    const paidFetch = createPaidFetch({
      ...baseConfig,
      fetchImpl: proxyFetch,
      budget: 500n,
    });

    // First call: 0 + 300 ≤ 500 → allowed, spend becomes 300
    const first = await paidFetch("https://api.example.com/resource");
    expect(first.status).toBe(200);

    // Swap to a fresh mock for the second call (independent 402→200 cycle).
    currentFetchImpl = makeMockGateway({ amount: "300", successReceipt: receipt });

    // Second call: 300 + 300 = 600 > 500 → blocked before signing
    await expect(
      paidFetch("https://api.example.com/resource"),
    ).rejects.toMatchObject({
      name: "BudgetExceededError",
      requested: 300n,
      spent: 300n,
      budget: 500n,
    });
  });

  it("counts spend from the PAYMENT-RESPONSE receipt header sent by the gateway", async () => {
    // The gateway sends back PAYMENT-RESPONSE (the x402 standard header).
    // This test verifies spend is extracted from that header, not from a header
    // the gateway never sends (the old bug read "x-payment-receipt").
    const receipt = { success: true, transaction: "0xccc", network: "eip155:84532" };

    // Use a proxy so we can swap the mock between calls.
    let currentMock = makeMockGateway({ amount: "200", successReceipt: receipt });
    const proxyFetch: typeof fetch = (input, init) => currentMock(input, init);

    // Budget of 350: first call (200) is allowed, second call (200) is blocked.
    const paidFetch = createPaidFetch({
      ...baseConfig,
      fetchImpl: proxyFetch,
      budget: 350n,
    });

    // First call — receipt should come from PAYMENT-RESPONSE.
    const response = await paidFetch("https://api.example.com/resource");
    expect(response.receipt).toBeDefined();
    expect(response.receipt?.success).toBe(true);
    expect(response.receipt?.transaction).toBe("0xccc");
    expect(response.receipt?.network).toBe("eip155:84532");

    // Swap mock for the second call.
    currentMock = makeMockGateway({ amount: "200", successReceipt: receipt });

    // Second call: 200 (spent) + 200 (requested) = 400 > 350 (budget) → blocked.
    // This proves spend was recorded from the PAYMENT-RESPONSE receipt above.
    await expect(
      paidFetch("https://api.example.com/resource"),
    ).rejects.toMatchObject({
      name: "BudgetExceededError",
      requested: 200n,
      spent: 200n,
      budget: 350n,
    });
  });

  it("does not record spend when the gateway returns no PAYMENT-RESPONSE", async () => {
    // No receipt header → receipt is undefined, spend should NOT accumulate.
    let currentMock = makeMockGateway({ amount: "400" }); // no successReceipt
    const proxyFetch: typeof fetch = (input, init) => currentMock(input, init);

    // Budget 500: each call costs 400. If spend were counted despite no receipt,
    // the second call would be blocked (400 + 400 = 800 > 500).
    const paidFetch = createPaidFetch({
      ...baseConfig,
      fetchImpl: proxyFetch,
      budget: 500n,
    });

    const first = await paidFetch("https://api.example.com/resource");
    expect(first.receipt).toBeUndefined();

    // Swap to a fresh mock.
    currentMock = makeMockGateway({ amount: "400" });

    // Second call: spend counter is still 0 → 0 + 400 ≤ 500 → allowed.
    const second = await paidFetch("https://api.example.com/resource");
    expect(second.status).toBe(200);
  });

  it("works correctly without a budget option (no limit)", async () => {
    // Calling without budget should never throw, even for large amounts.
    const receipt = { success: true, transaction: "0xddd", network: "eip155:84532" };
    const fetchImpl = makeMockGateway({
      amount: "999999999",
      successReceipt: receipt,
    });

    const paidFetch = createPaidFetch({ ...baseConfig, fetchImpl });
    const response = await paidFetch("https://api.example.com/resource");
    expect(response.status).toBe(200);
    expect(response.receipt?.success).toBe(true);
  });
});
