#!/usr/bin/env node
/**
 * Fail a release when a version file disagrees with the version
 * semantic-release computed.
 *
 * `scripts/set-version.js` rewrites `package.json`, its lockfile and
 * `product.yaml`. This runs immediately after it and asserts the rewrite
 * landed, so a partial write fails the release before npm sees it.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseProductYaml } from '@triflarejs/libproduct';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const requested = process.argv[2];
if (!requested) {
  process.stderr.write('[fx-core] usage: node scripts/check-version.js <version>\n');
  process.exit(1);
}

// Accept the release tag (`v1.2.3`) or the bare version semantic-release
// exposes as `nextRelease.version`.
const version = requested.replace(/^v/, '');

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
}

const failures = [];

function expect(label, actual) {
  if (actual !== version) failures.push(`${label}: expected ${version}, found ${actual ?? '(none)'}`);
}

const product = parseProductYaml(fs.readFileSync(path.join(ROOT, 'product.yaml'), 'utf8'));
expect('product.yaml', product.version);
expect('package.json', readJson('package.json').version);

const lock = readJson('package-lock.json');
expect('package-lock.json', lock.version);
expect('package-lock.json packages[""]', lock.packages?.['']?.version);

if (failures.length > 0) {
  process.stderr.write(`[fx-core] version check failed for ${version}:\n`);
  for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
  process.exit(1);
}

process.stdout.write(`[fx-core] ${version} matches product.yaml and package manifests\n`);
