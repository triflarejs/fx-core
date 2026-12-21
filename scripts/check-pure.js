#!/usr/bin/env node
/**
 * Enforce the pure-core import boundary.
 *
 * Walks the static import graph from `src/index.ts`, skips the lazy dynamic
 * runtime import, and fails on Node built-ins, `Buffer`, `process`, or a direct
 * runtime import inside pure modules.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const ENTRY = path.join(SRC, 'index.ts');
const FORBIDDEN_MODULES = new Set([
  'fs',
  'path',
  'zlib',
  'crypto',
  'child_process',
  'worker_threads',
  'os',
  'url',
  'module',
  'vm',
  'process',
  'net',
  'http',
  'https',
  'dgram',
  'dns',
  'cluster',
  'readline',
  'stream',
  'buffer',
]);
const IMPORT_PATTERN = /(?:^|\n)\s*(import|export)\s+(?:type\s+)?(?:[^"'()]*?\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_PATTERN = /import\s*\(\s*["']([^"']+)["']\s*\)/g;

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function resolveRelative(from, specifier) {
  const base = path.resolve(path.dirname(from), specifier.replace(/\.js$/, '.ts'));
  return fs.existsSync(base) ? base : null;
}

const problems = [];
const seen = new Set();
const queue = [ENTRY];

while (queue.length) {
  const file = queue.pop();
  if (seen.has(file)) continue;
  seen.add(file);
  const relative = path.relative(ROOT, file).replace(/\\/g, '/');
  const source = fs.readFileSync(file, 'utf8');
  const text = stripComments(source);

  if (/\bBuffer\b/.test(text)) problems.push(`${relative}: uses Buffer`);
  if (/\bprocess\b/.test(text)) problems.push(`${relative}: uses process`);
  if (/\brequire\s*\(/.test(text)) problems.push(`${relative}: uses require()`);

  for (const match of text.matchAll(IMPORT_PATTERN)) {
    if (/\b(?:import|export)\s+type\b/.test(match[0])) continue;
    const specifier = match[2];
    if (specifier.startsWith('.')) {
      const resolved = resolveRelative(file, specifier);
      if (!resolved) continue;
      if (resolved.startsWith(path.join(SRC, 'runtime') + path.sep)) {
        problems.push(`${relative}: static runtime import ${JSON.stringify(specifier)}`);
        continue;
      }
      queue.push(resolved);
    } else if (specifier.startsWith('node:') || FORBIDDEN_MODULES.has(specifier)) {
      problems.push(`${relative}: imports Node built-in ${JSON.stringify(specifier)}`);
    }
  }
  for (const match of text.matchAll(DYNAMIC_PATTERN)) {
    const specifier = match[1];
    if (specifier.startsWith('.')) {
      const resolved = resolveRelative(file, specifier);
      if (resolved && resolved.startsWith(path.join(SRC, 'runtime') + path.sep) && relative !== 'src/api.ts')
        problems.push(`${relative}: dynamic runtime import outside api.ts`);
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`[fx-core] pure check: ${problem}\n`);
  process.exit(1);
}
process.stdout.write('[fx-core] pure import graph is clean\n');
