#!/usr/bin/env node
/**
 * Write the version semantic-release computed into every place this package
 * publishes it.
 *
 * `@semantic-release/npm` owns `package.json`; this script also updates the
 * lockfile and `product.yaml`, which the runtime reports. A YAML round-trip
 * would drop product.yaml's comments, so only its `version:` line is rewritten.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const version = process.argv[2];
if (!version) {
  process.stderr.write('[fx-core] usage: node scripts/set-version.js <version>\n');
  process.exit(1);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function setPackageVersion() {
  const manifest = path.join(ROOT, 'package.json');
  const lockfile = path.join(ROOT, 'package-lock.json');

  const pkg = readJson(manifest);
  pkg.version = version;
  writeJson(manifest, pkg);

  const lock = readJson(lockfile);
  lock.version = version;
  if (lock.packages?.['']) lock.packages[''].version = version;
  writeJson(lockfile, lock);
}

function setProductVersion() {
  const file = path.join(ROOT, 'product.yaml');
  const source = fs.readFileSync(file, 'utf8');
  // Match the formatter's YAML style (single quotes); double quotes fail
  // `npm run format:check` on the release commit.
  const quoted = `'${version.replace(/'/g, "''")}'`;
  if (!/^version:\s*/m.test(source)) throw new Error('product.yaml has no version: line to update');
  const next = source.replace(/^(version:\s*).*$/m, (_match, prefix) => `${prefix}${quoted}`);
  if (next !== source) fs.writeFileSync(file, next);
}

setPackageVersion();
setProductVersion();
