import { createPublicKey, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { PaidReceipt, PaidReceiptPayload, PaidResponseMetadata } from "./types.js";

export const PAID_RECEIPT_HEADER = "x-paid-receipt";

/**
 * Receipt verification and portable receipt bundles.
 *
 * Batch verification time budget: `verifyReceipts` must verify 10,000 receipts
 * within 10 seconds on a single modern CPU core (i.e. <= 1 ms per receipt on
 * average). Provider public keys are parsed once per distinct key and cached
 * across the whole batch, so the budget is dominated by signature checks.
 */
export const RECEIPT_BATCH_TIME_BUDGET_MS = 10_000;
export const RECEIPT_BATCH_TIME_BUDGET_COUNT = 10_000;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function receiptPayloadMessage(payload: PaidReceiptPayload): string {
  return stableStringify(payload);
}

export function decodeReceiptHeader(headerValue: string): PaidReceipt {
  const decoded = Buffer.from(headerValue, "base64url").toString("utf8");
  return JSON.parse(decoded) as PaidReceipt;
}

/**
 * Extract a receipt from a fetch `Response` or `Headers` object. Returns `null`
 * when the header is absent or cannot be decoded, so adapters can share one
 * decoding path.
 */
export function extractReceiptFromHeaders(
  source: Response | Headers | { headers?: Headers | Record<string, string | string[] | undefined> },
): PaidReceipt | null {
  let raw: string | null | undefined;
  if (source instanceof Headers) {
    raw = source.get(PAID_RECEIPT_HEADER);
  } else if (typeof Response !== "undefined" && source instanceof Response) {
    raw = source.headers.get(PAID_RECEIPT_HEADER);
  } else if (source && "headers" in source && source.headers) {
    const headers = source.headers;
    if (headers instanceof Headers) {
      raw = headers.get(PAID_RECEIPT_HEADER);
    } else {
      const record = headers as Record<string, string | string[] | undefined>;
      const value = record[PAID_RECEIPT_HEADER] ?? record[PAID_RECEIPT_HEADER.toUpperCase()];
      raw = Array.isArray(value) ? value[0] : value;
    }
  }
  if (!raw) return null;
  try {
    return decodeReceiptHeader(raw);
  } catch {
    return null;
  }
}

/**
 * Build the `PaidResponseMetadata` object attached to adapter responses.
 */
export function attachReceiptMetadata(
  receipt: PaidReceipt | null,
  extra?: Partial<PaidResponseMetadata>,
): PaidResponseMetadata {
  return {
    receipt: receipt ?? undefined,
    ...extra,
  };
}

export function verifyReceipt(receipt: PaidReceipt): boolean {
  return verifyReceiptWithKeyRotation(receipt).ok;
}

export type ReceiptVerifyReason = 'ok' | 'unknown_key' | 'revoked_key' | 'bad_signature';

export interface ReceiptKeyEntry {
  keyId: string;
  publicKeyPem: string;
  revoked?: boolean;
}

/**
 * Resolve the signing key by receipt key id so rotated keys keep verifying
 * old receipts inside the dispute window. Revoked keys fail closed.
 */
export function verifyReceiptWithKeyRotation(
  receipt: PaidReceipt,
  keySet?: ReceiptKeyEntry[],
): { ok: boolean; reason: ReceiptVerifyReason } {
  const receiptWithId = receipt as PaidReceipt & { keyId?: string };
  const keyId = receiptWithId.keyId;
  if (keyId !== undefined && keySet !== undefined) {
    const entry = keySet.find((k) => k.keyId === keyId);
    if (!entry) return { ok: false, reason: 'unknown_key' };
    if (entry.revoked) return { ok: false, reason: 'revoked_key' };
  }
  const payload: PaidReceiptPayload = {
    receiptId: receipt.receiptId,
    requestHash: receipt.requestHash,
    route: receipt.route,
    unit: receipt.unit,
    quantity: receipt.quantity,
    amount: receipt.amount,
    rateCardVersion: receipt.rateCardVersion,
    ...(receipt.rateCardHash === undefined ? {} : { rateCardHash: receipt.rateCardHash }),
    fxRate: receipt.fxRate,
    fxSource: receipt.fxSource,
    fxObservedAt: receipt.fxObservedAt,
    channelId: receipt.channelId,
    stateNonce: receipt.stateNonce,
    timestamp: receipt.timestamp,
    signerPublicKey: receipt.signerPublicKey,
    keyId: keyId ?? 'primary-1',
  };

  try {
    const ok = verify(
      null,
      Buffer.from(receiptPayloadMessage(payload)),
      createPublicKey(receipt.signerPublicKey),
      Buffer.from(receipt.signature, "base64"),
    );
    return ok ? { ok: true, reason: 'ok' } : { ok: false, reason: 'bad_signature' };
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }
}

export function verifyReceiptRateCardHash(receipt: PaidReceipt, committedHash: string): boolean {
  return typeof receipt.rateCardHash === 'string'
    && receipt.rateCardHash.length > 0
    && receipt.rateCardHash === committedHash;
}

export interface ReceiptBatchOptions {
  /** Optional key set used to resolve/revoke signing keys by keyId. */
  keySet?: ReceiptKeyEntry[];
  /**
   * Optional provider key resolver. Called at most once per distinct
   * keyId/signerPublicKey across the batch; results are cached.
   */
  resolvePublicKey?: (keyId: string, signerPublicKey: string) => string | undefined;
}

export interface ReceiptBatchItemResult {
  index: number;
  receiptId: string;
  ok: boolean;
  reason: ReceiptVerifyReason;
}

export interface ReceiptBatchResult {
  results: ReceiptBatchItemResult[];
  total: number;
  verified: number;
  failed: number;
  /** Number of distinct provider keys parsed/cached during the batch. */
  cachedKeys: number;
}

/**
 * Verify many receipts at once. Provider public keys are resolved and parsed
 * once per distinct key and reused for every receipt in the batch. Individual
 * failures are reported per item and never throw.
 */
export function verifyReceipts(
  receipts: PaidReceipt[],
  options: ReceiptBatchOptions = {},
): ReceiptBatchResult {
  const keyCache = new Map<string, KeyObject | null>();
  const results: ReceiptBatchItemResult[] = [];

  const getKey = (receipt: PaidReceipt): KeyObject | null => {
    const receiptWithId = receipt as PaidReceipt & { keyId?: string };
    const keyId = receiptWithId.keyId ?? 'primary-1';
    const cacheKey = `${keyId}\u0000${receipt.signerPublicKey}`;
    if (keyCache.has(cacheKey)) return keyCache.get(cacheKey) ?? null;
    let pem = receipt.signerPublicKey;
    if (options.resolvePublicKey) {
      const resolved = options.resolvePublicKey(keyId, receipt.signerPublicKey);
      if (resolved !== undefined) pem = resolved;
    }
    let parsed: KeyObject | null = null;
    try {
      parsed = createPublicKey(pem);
    } catch {
      parsed = null;
    }
    keyCache.set(cacheKey, parsed);
    return parsed;
  };

  for (let index = 0; index < receipts.length; index++) {
    const receipt = receipts[index]!;
    let result: { ok: boolean; reason: ReceiptVerifyReason };
    try {
      const receiptWithId = receipt as PaidReceipt & { keyId?: string };
      const keyId = receiptWithId.keyId;
      if (keyId !== undefined && options.keySet !== undefined) {
        const entry = options.keySet.find((k) => k.keyId === keyId);
        if (!entry) {
          result = { ok: false, reason: 'unknown_key' };
        } else if (entry.revoked) {
          result = { ok: false, reason: 'revoked_key' };
        } else {
          result = verifyWithCachedKey(receipt, getKey(receipt));
        }
      } else {
        result = verifyWithCachedKey(receipt, getKey(receipt));
      }
    } catch {
      result = { ok: false, reason: 'bad_signature' };
    }
    results.push({
      index,
      receiptId: typeof receipt?.receiptId === 'string' ? receipt.receiptId : '',
      ok: result.ok,
      reason: result.reason,
    });
  }

  const verified = results.reduce((n, r) => n + (r.ok ? 1 : 0), 0);
  return {
    results,
    total: results.length,
    verified,
    failed: results.length - verified,
    cachedKeys: keyCache.size,
  };
}

function verifyWithCachedKey(
  receipt: PaidReceipt,
  key: KeyObject | null,
): { ok: boolean; reason: ReceiptVerifyReason } {
  if (key === null) return { ok: false, reason: 'bad_signature' };
  const receiptWithId = receipt as PaidReceipt & { keyId?: string };
  const payload: PaidReceiptPayload = {
    receiptId: receipt.receiptId,
    requestHash: receipt.requestHash,
    route: receipt.route,
    unit: receipt.unit,
    quantity: receipt.quantity,
    amount: receipt.amount,
    rateCardVersion: receipt.rateCardVersion,
    fxRate: receipt.fxRate,
    fxSource: receipt.fxSource,
    fxObservedAt: receipt.fxObservedAt,
    channelId: receipt.channelId,
    stateNonce: receipt.stateNonce,
    timestamp: receipt.timestamp,
    signerPublicKey: receipt.signerPublicKey,
    keyId: receiptWithId.keyId ?? 'primary-1',
    ...(receipt.rateCardHash !== undefined ? { rateCardHash: receipt.rateCardHash } : {}),
  };
  try {
    const ok = verify(
      null,
      Buffer.from(receiptPayloadMessage(payload)),
      key,
      Buffer.from(receipt.signature, 'base64'),
    );
    return ok ? { ok: true, reason: 'ok' } : { ok: false, reason: 'bad_signature' };
  } catch {
    return { ok: false, reason: 'bad_signature' };
  }
}

export const RECEIPT_BUNDLE_FORMAT_VERSION = 1;

export interface ReceiptBundleTotals {
  count: number;
  amount: number;
}

export interface ReceiptBundleManifest {
  formatVersion: number;
  channelId: string;
  finalState: string;
  totals: ReceiptBundleTotals;
}

export interface ReceiptBundleManifestInfo {
  channelId: string;
  finalState: string;
}

export interface ReceiptBundle {
  manifest: ReceiptBundleManifest;
  receipts: PaidReceipt[];
}

export interface ReceiptBundleReconciliation {
  ok: boolean;
  reasons: string[];
  manifestTotals: ReceiptBundleTotals;
  computedTotals: ReceiptBundleTotals;
  channelIdMatches: boolean;
}

function computeTotals(receipts: PaidReceipt[]): ReceiptBundleTotals {
  let amount = 0;
  for (const receipt of receipts) {
    const value = Number(receipt.amount);
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid receipt amount for receipt ${String(receipt.receiptId)}`);
    }
    amount += value;
  }
  return { count: receipts.length, amount };
}

/**
 * Serialize receipts into the portable bundle format: one JSON receipt per
 * line (JSONL) followed by a manifest line prefixed with `#manifest `.
 */
export function exportReceiptBundle(
  receipts: PaidReceipt[],
  manifestInfo: ReceiptBundleManifestInfo,
): string {
  if (!manifestInfo || typeof manifestInfo.channelId !== 'string' || manifestInfo.channelId === '') {
    throw new Error('exportReceiptBundle requires a non-empty channelId');
  }
  if (typeof manifestInfo.finalState !== 'string' || manifestInfo.finalState === '') {
    throw new Error('exportReceiptBundle requires a non-empty finalState');
  }
  const manifest: ReceiptBundleManifest = {
    formatVersion: RECEIPT_BUNDLE_FORMAT_VERSION,
    channelId: manifestInfo.channelId,
    finalState: manifestInfo.finalState,
    totals: computeTotals(receipts),
  };
  const lines = receipts.map((receipt) => JSON.stringify(receipt));
  lines.push(`#manifest ${JSON.stringify(manifest)}`);
  return `${lines.join('\n')}\n`;
}

const MANIFEST_PREFIX = '#manifest ';

/**
 * Parse and strictly validate a receipt bundle produced by
 * `exportReceiptBundle`. Accepts either the JSONL string or a Buffer.
 */
export function importReceiptBundle(input: string | Buffer): ReceiptBundle {
  const text = typeof input === 'string' ? input : input.toString('utf8');
  const rawLines = text.split(/\r?\n/);
  const receipts: PaidReceipt[] = [];
  let manifest: ReceiptBundleManifest | undefined;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (line.trim() === '') continue;
    if (line.startsWith(MANIFEST_PREFIX)) {
      if (manifest !== undefined) {
        throw new Error(`Duplicate manifest line at line ${i + 1}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.slice(MANIFEST_PREFIX.length));
      } catch {
        throw new Error(`Invalid manifest JSON at line ${i + 1}`);
      }
      manifest = validateManifest(parsed, i + 1);
      continue;
    }
    if (manifest !== undefined) {
      throw new Error(`Receipt line after manifest at line ${i + 1}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`Invalid receipt JSON at line ${i + 1}`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Receipt at line ${i + 1} must be a JSON object`);
    }
    const receipt = parsed as PaidReceipt;
    if (typeof receipt.receiptId !== 'string' || receipt.receiptId === '') {
      throw new Error(`Receipt at line ${i + 1} is missing receiptId`);
    }
    if (typeof receipt.amount !== 'number' || !Number.isFinite(receipt.amount)) {
      throw new Error(`Receipt at line ${i + 1} has an invalid amount`);
    }
    receipts.push(receipt);
  }

  if (manifest === undefined) {
    throw new Error('Receipt bundle is missing its manifest line');
  }
  return { manifest, receipts };
}

function validateManifest(value: unknown, lineNumber: number): ReceiptBundleManifest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Manifest at line ${lineNumber} must be a JSON object`);
  }
  const m = value as Record<string, unknown>;
  if (m.formatVersion !== RECEIPT_BUNDLE_FORMAT_VERSION) {
    throw new Error(
      `Unsupported bundle formatVersion at line ${lineNumber}: ${String(m.formatVersion)}`,
    );
  }
  if (typeof m.channelId !== 'string' || m.channelId === '') {
    throw new Error(`Manifest at line ${lineNumber} is missing channelId`);
  }
  if (typeof m.finalState !== 'string' || m.finalState === '') {
    throw new Error(`Manifest at line ${lineNumber} is missing finalState`);
  }
  const totals = m.totals as Record<string, unknown> | undefined;
  if (
    totals === undefined ||
    totals === null ||
    typeof totals !== 'object' ||
    typeof totals.count !== 'number' ||
    !Number.isInteger(totals.count) ||
    totals.count < 0 ||
    typeof totals.amount !== 'number' ||
    !Number.isFinite(totals.amount)
  ) {
    throw new Error(`Manifest at line ${lineNumber} has invalid totals`);
  }
  return {
    formatVersion: RECEIPT_BUNDLE_FORMAT_VERSION,
    channelId: m.channelId,
    finalState: m.finalState,
    totals: { count: totals.count, amount: totals.amount },
  };
}

/**
 * Reconcile a bundle's manifest totals against the receipts it contains and
 * against the channel's final state.
 */
export function reconcileReceiptBundle(
  bundle: ReceiptBundle,
  channelFinalState: { channelId: string; finalState: string },
): ReceiptBundleReconciliation {
  const reasons: string[] = [];
  const computedTotals = computeTotals(bundle.receipts);
  const manifestTotals = bundle.manifest.totals;

  if (manifestTotals.count !== computedTotals.count) {
    reasons.push(
      `manifest count ${manifestTotals.count} does not match receipt count ${computedTotals.count}`,
    );
  }
  if (Math.abs(manifestTotals.amount - computedTotals.amount) > 1e-9) {
    reasons.push(
      `manifest amount ${manifestTotals.amount} does not match summed amount ${computedTotals.amount}`,
    );
  }
  const channelIdMatches = bundle.manifest.channelId === channelFinalState.channelId;
  if (!channelIdMatches) {
    reasons.push(
      `manifest channelId ${bundle.manifest.channelId} does not match channel ${channelFinalState.channelId}`,
    );
  }
  if (bundle.manifest.finalState !== channelFinalState.finalState) {
    reasons.push(
      `manifest finalState ${bundle.manifest.finalState} does not match channel final state ${channelFinalState.finalState}`,
    );
  }
  for (const receipt of bundle.receipts) {
    if (receipt.channelId !== bundle.manifest.channelId) {
      reasons.push(
        `receipt ${receipt.receiptId} belongs to channel ${receipt.channelId}, not ${bundle.manifest.channelId}`,
      );
      break;
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    manifestTotals,
    computedTotals,
    channelIdMatches,
  };
}

