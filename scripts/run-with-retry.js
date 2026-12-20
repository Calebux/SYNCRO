#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.length < 1) {
  console.error('Usage: node scripts/run-with-retry.js "<command>" [report-file] [max-attempts]');
  process.exit(2);
}

const command = args[0];
const reportFile = args[1] || 'test-results/ci-retry-report.md';
const requestedAttempts = Number(args[2] || 2);

if (!Number.isInteger(requestedAttempts) || requestedAttempts < 1) {
  console.error('max-attempts must be a positive integer');
  process.exit(2);
}

// Repository policy permits at most one retry, for a maximum of two attempts.
const maxAttempts = Math.min(requestedAttempts, 2);
const retriesAllowed = maxAttempts - 1;
const reportPath = path.resolve(reportFile);
fs.mkdirSync(path.dirname(reportPath), { recursive: true });

const attempts = [];
let exitCode = 0;

for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
  console.log(`\n🔁 Attempt ${attempt}/${maxAttempts}: ${command}`);
  const result = spawnSync(command, {
    shell: true,
    stdio: 'inherit',
    env: process.env,
  });

  const detail = result.status === null
    ? `terminated by signal ${result.signal}`
    : `exit code ${result.status}`;
  attempts.push({
    attempt,
    status: result.status === null ? 'signal' : 'exit',
    detail,
  });

  if (result.status === 0) {
    exitCode = 0;
    break;
  }

  exitCode = result.status || 1;
  if (attempt < maxAttempts) {
    console.log(`⚠️ Attempt ${attempt} failed (${detail}); retrying once more...`);
  }
}

const passed = exitCode === 0;
const reportLines = [
  '# CI Retry Report',
  '',
  `- Command: \`${command}\``,
  `- Max attempts: ${maxAttempts}`,
  `- Retries allowed: ${retriesAllowed}`,
  `- Result: ${passed ? 'passed' : 'failed'}`,
  '- Attempts:',
];

for (const entry of attempts) {
  reportLines.push(`  - Attempt ${entry.attempt}: ${entry.status} (${entry.detail})`);
}

fs.writeFileSync(reportPath, `${reportLines.join('\n')}\n`);
console.log(`\n📝 Retry report written to ${reportPath}`);
process.exit(exitCode);
