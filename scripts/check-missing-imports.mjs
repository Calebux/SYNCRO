#!/usr/bin/env node
/**
 * CI guard (#1985): verifies that no source file in the repository imports a
 * relative module that does not exist on disk.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.d.ts'];
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  'target',
  'tmp',
  '.turbo',
  'out',
]);

// Default scan roots cover all gateway/v3/sdk/shared-protocol/apps folders so CI
// fails immediately on broken imports (like the removed apps/gateway skeleton).
// Pass `--all` to audit the entire repository.
const DEFAULT_SCAN_ROOTS = [
  'apps',
  'backend/src/v3',
  'backend/src/services/v3',
  'backend/src/routes/v3',
  'backend/src/routes/v3-gateway.ts',
  'backend/src/errors/gateway-error-response.ts',
  'sdk/src',
  'shared/src/types',
  'shared/src/logic/asset-units.ts',
];
const ALL_SCAN_ROOTS = ['apps', 'backend/src', 'sdk/src', 'shared/src', 'packages', 'scripts'];
const SCAN_ROOTS = process.argv.includes('--all') ? ALL_SCAN_ROOTS : DEFAULT_SCAN_ROOTS;

function collectFiles(target, out) {
  if (!fs.existsSync(target)) return;
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    if (SOURCE_EXTENSIONS.has(path.extname(target))) {
      out.push(target);
    }
    return;
  }
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function extractRelativeSpecifiers(source) {
  const cleaned = stripComments(source);
  const specifiers = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/g,
    /\brequire\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
    /\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
  ];
  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(cleaned)) !== null) {
      const spec = match[1].split('?')[0].split('#')[0];
      if (spec.includes('node_modules')) continue;
      specifiers.push(spec);
    }
  }
  return [...new Set(specifiers)];
}

function canResolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);

  // Exact file match
  if (fs.existsSync(base) && fs.statSync(base).isFile()) {
    return true;
  }

  // TypeScript ESM convention: import './foo.js' resolves to './foo.ts' / './foo.tsx'
  const ext = path.extname(base);
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    const stem = base.slice(0, -ext.length);
    const tsCandidates = ext === '.mjs'
      ? ['.mts', '.mjs']
      : ext === '.cjs'
        ? ['.cts', '.cjs']
        : ['.ts', '.tsx', '.d.ts', '.js', '.jsx'];
    for (const candidateExt of tsCandidates) {
      if (fs.existsSync(stem + candidateExt) && fs.statSync(stem + candidateExt).isFile()) {
        return true;
      }
    }
  }

  // Extensionless file match
  for (const candidateExt of RESOLVE_EXTENSIONS) {
    if (fs.existsSync(base + candidateExt) && fs.statSync(base + candidateExt).isFile()) {
      return true;
    }
  }

  // Directory index match
  if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
    for (const candidateExt of RESOLVE_EXTENSIONS) {
      const idx = path.join(base, `index${candidateExt}`);
      if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
        return true;
      }
    }
  }

  return false;
}

const files = [];
for (const root of SCAN_ROOTS) {
  collectFiles(path.join(repoRoot, root), files);
}

const missing = [];
for (const file of files) {
  const source = fs.readFileSync(file, 'utf8');
  for (const spec of extractRelativeSpecifiers(source)) {
    if (!canResolveRelative(file, spec)) {
      missing.push({
        file: path.relative(repoRoot, file),
        specifier: spec,
      });
    }
  }
}

if (missing.length > 0) {
  console.error(`❌ Found ${missing.length} unresolved relative import(s):`);
  for (const entry of missing) {
    console.error(`  - ${entry.file} -> "${entry.specifier}"`);
  }
  process.exit(1);
}

console.log(`✅ Checked ${files.length} source files — all relative imports resolve.`);
