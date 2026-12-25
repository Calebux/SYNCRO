import { randomUUID } from "node:crypto";
import { GatewaySdkError } from "../generated/gateway-errors.js";

export interface RetryRuntime {
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface DefaultRetryPolicy {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  maxTotalDurationMs?: number;
  /**
   * Maximum total time (ms) the SDK will wait on cap-full admission
   * rejections before giving up and raising a {@link CapExhaustedError}.
   *
   * During this window the SDK retries with the **same** idempotency key
   * so no duplicate channel state is ever signed.
   *
   * Set to `0` to disable cap-full retries entirely.
   * Defaults to `30_000` (30 s).
   */
  maxCapWaitMs?: number;
}

export interface RetryAttemptContext {
  attempt: number;
  idempotencyKey: string;
}

export interface LogicalCallOptions {
  idempotencyKey?: string;
}

export class IdempotencyKeyReuseError extends Error {
  constructor(key: string) {
    super(`Idempotency key "${key}" was already used for another logical call.`);
    this.name = "IdempotencyKeyReuseError";
  }
}

/**
 * Raised when cumulative waiting on cap-full admission rejections exceeds
 * {@link DefaultRetryPolicy.maxCapWaitMs}.
 *
 * The original {@link GatewaySdkError} with
 * `code === 'GATEWAY_ADMISSION_CAP_FULL'` is available as `cause`.
 */
export class CapExhaustedError extends Error {
  /** Total milliseconds spent waiting before giving up. */
  readonly waitedMs: number;
  /** The last cap-full error returned by the gateway. */
  readonly cause: GatewaySdkError;

  constructor(waitedMs: number, cause: GatewaySdkError) {
    super(
      `Gateway capacity remained full after waiting ${waitedMs} ms (maxCapWaitMs budget exhausted).`,
    );
    this.name = "CapExhaustedError";
    this.waitedMs = waitedMs;
    this.cause = cause;
  }
}

const DEFAULT_POLICY: Required<DefaultRetryPolicy> = {
  maxAttempts: 4,
  baseDelayMs: 100,
  maxDelayMs: 2_000,
  jitterRatio: 0.2,
  maxTotalDurationMs: 10_000,
  maxCapWaitMs: 30_000,
};

function resolveRetryDelay(error: unknown): number | null {
  if (error instanceof GatewaySdkError) {
    if (!error.retryable) return null;
    if (typeof error.retryAfterMs === "number") return error.retryAfterMs;
    return null;
  }
  return null;
}

/** Returns true when this error is a cap-full admission rejection. */
function isCapFullError(error: unknown): error is GatewaySdkError {
  return (
    error instanceof GatewaySdkError &&
    error.code === "GATEWAY_ADMISSION_CAP_FULL"
  );
}

export class LogicalCallManager {
  private readonly usedKeys = new Set<string>();
  private readonly runtime: Required<RetryRuntime>;
  private readonly policy: Required<DefaultRetryPolicy>;

  constructor(policy: DefaultRetryPolicy = {}, runtime: RetryRuntime = {}) {
    this.policy = { ...DEFAULT_POLICY, ...policy };
    this.runtime = {
      nowMs: runtime.nowMs ?? (() => Date.now()),
      sleepMs: runtime.sleepMs ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))),
      random: runtime.random ?? (() => Math.random()),
    };
  }

  /** Maximum retry span for this manager's configured policy, in milliseconds. */
  get maxRetrySpanMs(): number {
    return this.policy.maxTotalDurationMs;
  }

  beginLogicalCall(options: LogicalCallOptions = {}): string {
    const key = options.idempotencyKey ?? randomUUID();
    if (this.usedKeys.has(key)) {
      throw new IdempotencyKeyReuseError(key);
    }
    this.usedKeys.add(key);
    return key;
  }

  async executeWithRetry<T>(
    operation: (context: RetryAttemptContext) => Promise<T>,
    options: LogicalCallOptions = {},
  ): Promise<T> {
    const idempotencyKey = this.beginLogicalCall(options);
    const started = this.runtime.nowMs();
    let capWaitedMs = 0;
    let lastError: unknown;

    for (let attempt = 0; attempt < this.policy.maxAttempts; attempt++) {
      try {
        return await operation({ attempt, idempotencyKey });
      } catch (error) {
        lastError = error;
        const isLastAttempt = attempt >= this.policy.maxAttempts - 1;
        if (isLastAttempt) {
          break;
        }

        // ── Cap-full admission path ───────────────────────────────────────
        // The gateway is temporarily over capacity and has supplied a
        // Retry-After hint.  We honour it up to maxCapWaitMs, then surface
        // a typed CapExhaustedError so the caller can handle it distinctly.
        // The idempotency key is NEVER refreshed here — the same key is
        // reused across all cap-full retries to prevent duplicate charges.
        if (isCapFullError(error)) {
          if (this.policy.maxCapWaitMs === 0) {
            // Caller opted out of cap-full retries.
            throw new CapExhaustedError(0, error);
          }

          const delay = typeof error.retryAfterMs === "number" ? error.retryAfterMs : 1_000;

          if (capWaitedMs + delay > this.policy.maxCapWaitMs) {
            throw new CapExhaustedError(capWaitedMs, error);
          }

          await this.runtime.sleepMs(delay);
          capWaitedMs += delay;
          continue;
        }

        // ── Standard retryable path ───────────────────────────────────────
        let delay = resolveRetryDelay(error);
        if (delay === null) {
          break;
        }

        const elapsed = this.runtime.nowMs() - started;
        if (elapsed + delay > this.policy.maxTotalDurationMs) {
          break;
        }

        await this.runtime.sleepMs(delay);
      }
    }

    throw lastError;
  }
}
