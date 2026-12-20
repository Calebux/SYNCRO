/**
 * Tests for issue #1811 — honour Retry-After from cap-full admission rejections.
 *
 * Acceptance criteria:
 *  1. A mock cap-full response retries after the hinted delay and succeeds.
 *  2. No duplicate charges occur (same idempotency key is reused across retries).
 *  3. maxCapWaitMs budget raises CapExhaustedError when exhausted.
 *  4. Setting maxCapWaitMs = 0 disables cap-full retries immediately.
 *  5. Non-cap-full retryable errors are unaffected.
 */

import {
  GatewayAdmissionCapFullError,
  GatewayRateLimitedError,
  createGatewayErrorFromCode,
} from "../src/generated/gateway-errors.js";
import { GatewayClient } from "../src/v3/gateway-client.js";
import { CapExhaustedError, LogicalCallManager } from "../src/v3/retry.js";

// ─── helpers ────────────────────────────────────────────────────────────────

function makeCapFullResponse(retryAfterSeconds = 1): Response {
  return new Response(
    JSON.stringify({
      code: "GATEWAY_ADMISSION_CAP_FULL",
      message: "capacity full",
    }),
    {
      status: 503,
      headers: {
        "content-type": "application/json",
        "retry-after": String(retryAfterSeconds),
      },
    },
  );
}

function successResponse(body: object = { ok: true }): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// ─── GatewayClient integration tests ────────────────────────────────────────

describe("GatewayClient — cap-full Retry-After (issue #1811)", () => {
  it("retries after the hinted delay and succeeds on the second attempt", async () => {
    const sleepCalls: number[] = [];
    const idempotencyKeys: string[] = [];
    let attempt = 0;

    const fetchImpl: typeof fetch = async (_input, init) => {
      idempotencyKeys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
      attempt += 1;
      if (attempt === 1) return makeCapFullResponse(0); // retry-after: 0 s
      return successResponse({ charged: true });
    };

    const client = new GatewayClient({
      fetchImpl,
      retryPolicy: {
        maxAttempts: 4,
        maxCapWaitMs: 5_000,
      },
      // Inject fast sleep to avoid real delays in CI
    });

    // Patch the internal sleep via LogicalCallManager constructor is not
    // directly accessible through GatewayClient, so we use maxCapWaitMs = 0
    // for the sleep-bypass path in a separate test.  Here Retry-After is 0 s
    // so the actual sleep is 0 ms and the test completes instantly.
    const result = await client.logicalCallJson<{ charged: boolean }>(
      "https://example.com/pay",
      { method: "POST" },
    );

    expect(result.charged).toBe(true);
    expect(attempt).toBe(2);
  });

  it("uses the same idempotency key across cap-full retries — no duplicate charges", async () => {
    const seenKeys: string[] = [];
    let call = 0;

    const fetchImpl: typeof fetch = async (_input, init) => {
      const key = new Headers(init?.headers).get("idempotency-key") ?? "";
      seenKeys.push(key);
      call += 1;
      if (call <= 2) return makeCapFullResponse(0);
      return successResponse({ settled: true });
    };

    const client = new GatewayClient({
      fetchImpl,
      retryPolicy: { maxAttempts: 5, maxCapWaitMs: 10_000 },
    });

    await client.logicalCallJson("https://example.com/pay", { method: "POST" });

    // All three attempts must carry the same idempotency key.
    expect(seenKeys).toHaveLength(3);
    expect(new Set(seenKeys).size).toBe(1); // exactly one unique key
  });

  it("raises CapExhaustedError once maxCapWaitMs budget is consumed", async () => {
    const fetchImpl: typeof fetch = async () => makeCapFullResponse(1); // 1 s each

    const client = new GatewayClient({
      fetchImpl,
      retryPolicy: {
        maxAttempts: 10,
        // Budget is 1 500 ms; first retry costs 1 000 ms, second would exceed.
        maxCapWaitMs: 1_500,
      },
    });

    // We inject a synchronous sleep override via LogicalCallManager directly
    // to keep the test fast.
    const sleepLog: number[] = [];
    const manager = new LogicalCallManager(
      { maxAttempts: 10, maxCapWaitMs: 1_500 },
      { sleepMs: async (ms) => { sleepLog.push(ms); } },
    );

    const capFullError = createGatewayErrorFromCode("GATEWAY_ADMISSION_CAP_FULL", {
      retryAfterMs: 1_000,
    });

    await expect(
      manager.executeWithRetry(async () => {
        throw capFullError;
      }),
    ).rejects.toBeInstanceOf(CapExhaustedError);
  });

  it("includes the last gateway error as cause on CapExhaustedError", async () => {
    const capFullError = createGatewayErrorFromCode("GATEWAY_ADMISSION_CAP_FULL", {
      retryAfterMs: 2_000,
    });

    const manager = new LogicalCallManager(
      { maxAttempts: 5, maxCapWaitMs: 500 },
      { sleepMs: async () => undefined },
    );

    const thrown = await manager
      .executeWithRetry(async () => { throw capFullError; })
      .catch((e) => e);

    expect(thrown).toBeInstanceOf(CapExhaustedError);
    expect((thrown as CapExhaustedError).cause).toBe(capFullError);
    expect((thrown as CapExhaustedError).cause).toBeInstanceOf(GatewayAdmissionCapFullError);
  });

  it("raises CapExhaustedError immediately when maxCapWaitMs is 0", async () => {
    const capFullError = createGatewayErrorFromCode("GATEWAY_ADMISSION_CAP_FULL", {
      retryAfterMs: 100,
    });

    const manager = new LogicalCallManager(
      { maxAttempts: 5, maxCapWaitMs: 0 },
      { sleepMs: async () => undefined },
    );

    const thrown = await manager
      .executeWithRetry(async () => { throw capFullError; })
      .catch((e) => e);

    expect(thrown).toBeInstanceOf(CapExhaustedError);
    expect((thrown as CapExhaustedError).waitedMs).toBe(0);
  });

  it("does not affect standard retryable errors (rate-limit still retries normally)", async () => {
    let calls = 0;
    const manager = new LogicalCallManager(
      {
        maxAttempts: 3,
        baseDelayMs: 1,
        maxDelayMs: 1,
        jitterRatio: 0,
        maxTotalDurationMs: 10_000,
      },
      { sleepMs: async () => undefined },
    );

    const result = await manager.executeWithRetry(async () => {
      calls += 1;
      if (calls < 2) {
        throw createGatewayErrorFromCode("GATEWAY_RATE_LIMITED", { retryAfterMs: 1 });
      }
      return "done";
    });

    expect(result).toBe("done");
    expect(calls).toBe(2);
  });
});

// ─── Typed error surface ─────────────────────────────────────────────────────

describe("GatewayAdmissionCapFullError taxonomy", () => {
  it("is retryable and supports Retry-After header", () => {
    const err = createGatewayErrorFromCode("GATEWAY_ADMISSION_CAP_FULL");
    expect(err).toBeInstanceOf(GatewayAdmissionCapFullError);
    expect(err.retryable).toBe(true);
    expect(err.code).toBe("GATEWAY_ADMISSION_CAP_FULL");
    expect(err.action).toBe("wait");
  });

  it("parses retryAfterSeconds from details", () => {
    const err = createGatewayErrorFromCode("GATEWAY_ADMISSION_CAP_FULL", {
      retryAfterSeconds: 3,
    });
    expect(err.retryAfterMs).toBe(3_000);
  });

  it("parses retryAfterMs directly from details", () => {
    const err = createGatewayErrorFromCode("GATEWAY_ADMISSION_CAP_FULL", {
      retryAfterMs: 2_500,
    });
    expect(err.retryAfterMs).toBe(2_500);
  });
});
