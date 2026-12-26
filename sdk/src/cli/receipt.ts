#!/usr/bin/env node
/**
 * Receipt CLI entry point.
 *
 * Accepts either:
 *   - a single receipt (JSON object), or
 *   - a receipt bundle (JSONL with a manifest header, or a `.jsonl` / bundle file).
 *
 * For bundles, the CLI imports the bundle, verifies every receipt with
 * `verifyReceipts` (which caches provider keys), prints per-item results and
 * summary counts, and reconciles the bundle totals against the channel's
 * final state. Exits non-zero on any verification or reconciliation failure.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  exportReceiptBundle,
  importReceiptBundle,
  verifyReceipt,
  verifyReceipts,
} from '../receipts/index.js';

export interface CliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const defaultIO: CliIO = {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
};

export interface ReceiptCliOptions {
  /** Path to a single receipt JSON file or a receipt bundle file. */
  input: string;
  /** Optional path to write an exported bundle (only for single receipts). */
  exportPath?: string;
  /** Optional channel ID used for reconciliation when not present in the bundle. */
  channelId?: string;
  /** Optional final state used for reconciliation when not present in the bundle. */
  finalState?: string;
  /** Optional JSON file containing the channel final state for reconciliation. */
  finalStatePath?: string;
  io?: CliIO;
}

export interface ReceiptCliResult {
  exitCode: number;
  verified: number;
  failed: number;
  reconciled: boolean;
}

interface BundleManifestLike {
  channelId?: string;
  finalState?: string;
  totals?: Record<string, unknown>;
  count?: number;
}

interface BundleLike {
  manifest?: BundleManifestLike;
  receipts?: unknown[];
  items?: unknown[];
  entries?: unknown[];
}

interface VerificationItemResult {
  ok?: boolean;
  valid?: boolean;
  verified?: boolean;
  receiptId?: string;
  id?: string;
  error?: string;
  reason?: string;
}

interface VerificationSummary {
  results?: VerificationItemResult[];
  items?: VerificationItemResult[];
  verified?: number;
  failed?: number;
  total?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Detect whether the raw input looks like a bundle.
 *
 * A bundle is either:
 *   - a JSONL document whose first non-empty line is a manifest header
 *     (an object with a `manifest` marker or a `channelId`/`finalState` pair), or
 *   - a JSON document containing a `manifest` object and a receipt collection.
 */
export function looksLikeBundle(raw: string, filePath?: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return false;

  // JSON document form.
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        if (isRecord(parsed.manifest)) return true;
        if (Array.isArray(parsed.receipts) || Array.isArray(parsed.items)) {
          return true;
        }
      }
    } catch {
      // Not a single JSON document; fall through to JSONL detection.
    }
  }

  // JSONL form: inspect the first non-empty line.
  const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim().length > 0);
  if (firstLine) {
    try {
      const parsed: unknown = JSON.parse(firstLine);
      if (isRecord(parsed)) {
        if (isRecord(parsed.manifest)) return true;
        if ('channelId' in parsed && 'finalState' in parsed) return true;
        if (parsed.type === 'manifest' || parsed.kind === 'manifest') return true;
      }
    } catch {
      // Not JSONL.
    }
  }

  // Fall back to file extension.
  if (filePath) {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.jsonl') || lower.endsWith('.bundle')) return true;
  }

  return false;
}

function extractReceipts(bundle: BundleLike): unknown[] {
  if (Array.isArray(bundle.receipts)) return bundle.receipts;
  if (Array.isArray(bundle.items)) return bundle.items;
  if (Array.isArray(bundle.entries)) return bundle.entries;
  return [];
}

function extractManifest(bundle: BundleLike): BundleManifestLike {
  if (isRecord(bundle.manifest)) return bundle.manifest as BundleManifestLike;
  return {};
}

function itemSucceeded(item: VerificationItemResult): boolean {
  if (typeof item.ok === 'boolean') return item.ok;
  if (typeof item.valid === 'boolean') return item.valid;
  if (typeof item.verified === 'boolean') return item.verified;
  return false;
}

function itemLabel(item: VerificationItemResult, index: number): string {
  return item.receiptId ?? item.id ?? `#${index + 1}`;
}

function itemFailureReason(item: VerificationItemResult): string {
  return item.error ?? item.reason ?? 'verification failed';
}

function normalizeTotals(totals: Record<string, unknown> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!totals) return out;
  for (const [key, value] of Object.entries(totals)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === 'string') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) out[key] = parsed;
    }
  }
  return out;
}

function totalsEqual(
  a: Record<string, number>,
  b: Record<string, number>,
): { equal: boolean; diffs: string[] } {
  const diffs: string[] = [];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const av = a[key];
    const bv = b[key];
    if (av === undefined || bv === undefined) {
      diffs.push(`${key}: bundle=${av ?? 'missing'} final=${bv ?? 'missing'}`);
      continue;
    }
    if (Math.abs(av - bv) > 1e-9) {
      diffs.push(`${key}: bundle=${av} final=${bv}`);
    }
  }
  return { equal: diffs.length === 0, diffs };
}

async function readFinalStateFromFile(
  path: string,
): Promise<{ channelId?: string; finalState?: string; totals?: Record<string, unknown> }> {
  const raw = await readFile(resolve(path), 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`Final state file ${path} must contain a JSON object`);
  }
  const totals = isRecord(parsed.totals) ? parsed.totals : undefined;
  return {
    channelId: typeof parsed.channelId === 'string' ? parsed.channelId : undefined,
    finalState: typeof parsed.finalState === 'string' ? parsed.finalState : undefined,
    totals,
  };
}

async function runSingleReceipt(
  raw: string,
  options: ReceiptCliOptions,
  io: CliIO,
): Promise<ReceiptCliResult> {
  const receipt: unknown = JSON.parse(raw);
  const result = await verifyReceipt(receipt as never);
  const ok = isRecord(result)
    ? typeof result.ok === 'boolean'
      ? result.ok
      : typeof result.valid === 'boolean'
        ? result.valid
        : typeof result.verified === 'boolean'
          ? result.verified
          : false
    : Boolean(result);

  if (ok) {
    io.stdout('receipt: verified');
  } else {
    const reason =
      isRecord(result) && typeof result.error === 'string'
        ? result.error
        : isRecord(result) && typeof result.reason === 'string'
          ? result.reason
          : 'verification failed';
    io.stderr(`receipt: FAILED (${reason})`);
  }

  if (options.exportPath) {
    const exported = await exportReceiptBundle({
      receipts: [receipt],
      channelId: options.channelId,
      finalState: options.finalState,
    } as never);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(resolve(options.exportPath), exported as unknown as string, 'utf8');
    io.stdout(`exported bundle to ${options.exportPath}`);
  }

  return {
    exitCode: ok ? 0 : 1,
    verified: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    reconciled: true,
  };
}

async function runBundle(
  raw: string,
  options: ReceiptCliOptions,
  io: CliIO,
): Promise<ReceiptCliResult> {
  const imported = (await importReceiptBundle(raw as never)) as unknown as BundleLike;
  const bundle: BundleLike = isRecord(imported) ? (imported as BundleLike) : {};
  const manifest = extractManifest(bundle);
  const receipts = extractReceipts(bundle);

  io.stdout(`bundle: ${receipts.length} receipt(s)`);
  if (manifest.channelId) io.stdout(`channel: ${manifest.channelId}`);
  if (manifest.finalState) io.stdout(`final state: ${manifest.finalState}`);

  const verification = (await verifyReceipts(receipts as never)) as unknown as
    | VerificationSummary
    | VerificationItemResult[];
  const results: VerificationItemResult[] = Array.isArray(verification)
    ? verification
    : Array.isArray(verification?.results)
      ? verification.results
      : Array.isArray(verification?.items)
        ? verification.items
        : [];

  let verified = 0;
  let failed = 0;
  results.forEach((item, index) => {
    const ok = itemSucceeded(item);
    if (ok) {
      verified += 1;
      io.stdout(`  [ok] ${itemLabel(item, index)}`);
    } else {
      failed += 1;
      io.stderr(`  [fail] ${itemLabel(item, index)}: ${itemFailureReason(item)}`);
    }
  });

  // Account for receipts that produced no result entry.
  const missing = receipts.length - results.length;
  if (missing > 0) {
    failed += missing;
    io.stderr(`  [fail] ${missing} receipt(s) produced no verification result`);
  }

  io.stdout(`summary: ${verified} verified, ${failed} failed, ${receipts.length} total`);

  // Reconcile bundle totals against the channel final state.
  let reconciled = true;
  const bundleTotals = normalizeTotals(manifest.totals);

  let finalStateTotals: Record<string, number> | undefined;
  let finalStateLabel = manifest.finalState;

  if (options.finalStatePath) {
    const fromFile = await readFinalStateFromFile(options.finalStatePath);
    finalStateTotals = normalizeTotals(fromFile.totals);
    finalStateLabel = finalStateLabel ?? fromFile.finalState;
  } else if (isRecord(manifest.finalState) && isRecord(manifest.finalState.totals)) {
    finalStateTotals = normalizeTotals(manifest.finalState.totals);
  } else if (isRecord(manifest) && isRecord((manifest as Record<string, unknown>).finalStateTotals)) {
    finalStateTotals = normalizeTotals(
      (manifest as Record<string, unknown>).finalStateTotals as Record<string, unknown>,
    );
  }

  if (finalStateTotals) {
    const { equal, diffs } = totalsEqual(bundleTotals, finalStateTotals);
    if (equal) {
      io.stdout('reconciliation: totals match channel final state');
    } else {
      reconciled = false;
      io.stderr('reconciliation: FAILED — bundle totals do not match channel final state');
      for (const diff of diffs) {
        io.stderr(`  ${diff}`);
      }
    }
  } else if (finalStateLabel) {
    io.stderr(
      'reconciliation: skipped — no final state totals available for comparison',
    );
  } else {
    io.stderr('reconciliation: skipped — bundle has no final state reference');
  }

  const exitCode = failed > 0 || !reconciled ? 1 : 0;
  return { exitCode, verified, failed, reconciled };
}

export async function runReceiptCli(options: ReceiptCliOptions): Promise<ReceiptCliResult> {
  const io = options.io ?? defaultIO;
  const raw = await readFile(resolve(options.input), 'utf8');

  if (looksLikeBundle(raw, options.input)) {
    return runBundle(raw, options, io);
  }
  return runSingleReceipt(raw, options, io);
}

function parseArgs(argv: string[]): ReceiptCliOptions {
  const args = [...argv];
  let input: string | undefined;
  let exportPath: string | undefined;
  let channelId: string | undefined;
  let finalState: string | undefined;
  let finalStatePath: string | undefined;

  while (args.length > 0) {
    const arg = args.shift() as string;
    switch (arg) {
      case '--export':
      case '-e':
        exportPath = args.shift();
        break;
      case '--channel':
      case '-c':
        channelId = args.shift();
        break;
      case '--final-state':
        finalState = args.shift();
        break;
      case '--final-state-file':
        finalStatePath = args.shift();
        break;
      case '--help':
      case '-h':
        defaultIO.stdout(
          [
            'Usage: receipt <input> [options]',
            '',
            'Options:',
            '  -e, --export <path>            Export a single receipt as a bundle',
            '  -c, --channel <id>             Channel ID for reconciliation',
            '      --final-state <state>      Final state label for reconciliation',
            '      --final-state-file <path>  JSON file with channel final state totals',
            '  -h, --help                     Show this help',
          ].join('\n'),
        );
        process.exit(0);
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`);
        }
        if (!input) {
          input = arg;
        } else {
          throw new Error(`Unexpected argument: ${arg}`);
        }
    }
  }

  if (!input) {
    throw new Error('Missing input file. Run with --help for usage.');
  }

  return { input, exportPath, channelId, finalState, finalStatePath };
}

async function main(): Promise<void> {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = await runReceiptCli(options);
    process.exit(result.exitCode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    defaultIO.stderr(`error: ${message}`);
    process.exit(1);
  }
}

const isDirectRun =
  typeof process !== 'undefined' &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  void main();
}