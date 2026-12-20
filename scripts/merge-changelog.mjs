#!/usr/bin/env node
/**
 * Unions the release sections of two changelog files.
 *
 * Semantic Release prepends one `# <version> (<date>)` section per release, so a
 * promotion merge that takes either side wins one channel and silently drops the
 * sections that only exist on the other one. This keeps both: every section found
 * in either file is written exactly once, newest version first.
 *
 * Usage: node scripts/merge-changelog.mjs --file CHANGELOG.md [--extra other.md]
 * Missing files are treated as empty, so the first promotion of a channel works.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const HEADING = /^#\s+(v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)(?:\s|$)/;

function fail(message) {
  console.error(`merge-changelog: ${message}`);
  process.exit(1);
}

function parseArguments(argv) {
  let file = 'CHANGELOG.md';
  const extras = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--file' || argument === '--extra') {
      const value = argv[index + 1];
      if (!value) fail(`${argument} needs a path`);
      if (argument === '--file') file = value;
      else extras.push(value);
      index += 1;
      continue;
    }
    fail(`unknown argument: ${argument}`);
  }
  return { file, extras };
}

function parse(text) {
  const preamble = [];
  const sections = [];
  let current = null;
  for (const line of text.split('\n')) {
    const heading = line.match(HEADING);
    if (heading) {
      current = { version: heading[1], lines: [line] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  return {
    preamble: preamble.join('\n').trim(),
    sections: sections.map(({ version, lines }) => ({
      version,
      body: lines.join('\n').replace(/\s+$/, ''),
    })),
  };
}

function splitVersion(version) {
  const clean = version.replace(/^v/, '').split('+')[0];
  const dash = clean.indexOf('-');
  return {
    numeric: (dash === -1 ? clean : clean.slice(0, dash)).split('.').map(Number),
    prerelease: dash === -1 ? '' : clean.slice(dash + 1),
  };
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

export function compareVersions(left, right) {
  const a = splitVersion(left);
  const b = splitVersion(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.numeric[index] ?? 0) - (b.numeric[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (a.prerelease === b.prerelease) return 0;
  // A stable release always sorts above any of its prereleases.
  if (a.prerelease === '') return 1;
  if (b.prerelease === '') return -1;

  const leftParts = a.prerelease.split('.');
  const rightParts = b.prerelease.split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const x = leftParts[index];
    const y = rightParts[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const difference = compareIdentifiers(x, y);
    if (difference !== 0) return difference;
  }
  return 0;
}

const { file, extras } = parseArguments(process.argv.slice(2));

const merged = new Map();
const add = (section) => {
  const key = section.version.replace(/^v/, '');
  if (!merged.has(key)) merged.set(key, section);
};

let preamble = '';
for (const path of [file, ...extras]) {
  if (!existsSync(path)) continue;
  const parsed = parse(readFileSync(path, 'utf8'));
  if (path === file) preamble = parsed.preamble;
  for (const section of parsed.sections) add(section);
}

const sections = [...merged.values()].sort((left, right) => compareVersions(right.version, left.version));
const output = [preamble, ...sections.map((section) => section.body)].filter(Boolean).join('\n\n');

writeFileSync(file, `${output}\n`);
console.log(
  sections.length === 0
    ? `merge-changelog: ${file} has no release sections`
    : `merge-changelog: ${file} has ${sections.length} release section(s), ${sections[0].version} .. ${sections.at(-1).version}`,
);
