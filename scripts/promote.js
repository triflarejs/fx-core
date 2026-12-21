#!/usr/bin/env node
/**
 * Advance one release channel to the next: `alpha` -> `beta`, `beta` -> `latest`.
 *
 * Every promotion conflicts in the files semantic-release rewrites on both
 * branches (`CHANGELOG.md`, `package.json`, `package-lock.json`,
 * `product.yaml`), and the web conflict editor cannot resolve a lockfile. This
 * script applies a fixed policy instead:
 *
 * - `CHANGELOG.md` keeps the release sections of both channels, newest first.
 * - Version files and the release tooling take the source channel's copy;
 *   semantic-release rewrites versions for the target channel on the next run,
 *   and the tooling is promoted forward with the channel.
 * - Any other conflict aborts and leaves the merge for a person.
 *
 * The merge is committed locally. Push it (or let the Promote workflow push it)
 * and the Release workflow versions, tags, and publishes the target channel.
 *
 * Usage: node scripts/promote.js <source> <target>
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';
import { mergeChangelogs } from './lib/changelog.js';

const PROMOTIONS = new Set(['alpha:beta', 'beta:latest']);
const CHANGELOG_FILE = 'CHANGELOG.md';
const REGENERATED_FILES = new Set([
  CHANGELOG_FILE,
  'package.json',
  'package-lock.json',
  'product.yaml',
  // Both channels can add release tooling independently, which git reports as
  // an add/add conflict even when the source simply has the newer version.
  'scripts/sync-prerelease.js',
  'scripts/promote.js',
  'scripts/lib/changelog.js',
]);
// The identity semantic-release uses for its own release commit.
const IDENTITY = [
  '-c',
  'user.name=semantic-release-bot',
  '-c',
  'user.email=32174276+semantic-release-bot@users.noreply.github.com',
];

const [source, target] = process.argv.slice(2);

if (!source || !target || !PROMOTIONS.has(`${source}:${target}`)) {
  process.stderr.write(
    '[fx-core] usage: node scripts/promote.js <source> <target>\n' +
      '[fx-core] valid promotions: alpha beta, beta latest\n',
  );
  process.exit(1);
}

function git(args, options = {}) {
  return execFileSync('git', [...IDENTITY, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

function fail(message) {
  process.stderr.write(`[fx-core] ${message}\n`);
  process.exit(1);
}

function mergeInProgress() {
  try {
    git(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
    return true;
  } catch {
    return false;
  }
}

function abortUnresolvable(files) {
  git(['merge', '--abort'], { stdio: 'inherit' });
  throw new Error(`[fx-core] cannot promote ${source} to ${target}; resolve these ` + `conflicts manually: ${files}`);
}

/**
 * Resolve conflicts in files the release tooling owns.
 *
 * Version files take the source channel's content so promoted dependency
 * changes are kept; semantic-release rewrites their versions after the push.
 */
function resolveRegeneratedConflicts() {
  const conflicted = git(['diff', '--name-only', '--diff-filter=U'])
    .split('\n')
    .map((file) => file.trim())
    .filter(Boolean);
  const unexpected = conflicted.filter((file) => !REGENERATED_FILES.has(file));

  if (conflicted.length === 0 || unexpected.length > 0) {
    abortUnresolvable(unexpected.length > 0 ? unexpected.join(', ') : '(no conflicted files)');
  }

  for (const file of conflicted) {
    if (file === CHANGELOG_FILE) {
      let merged;
      try {
        merged = mergeChangelogs(git(['show', `:2:${file}`]), git(['show', `:3:${file}`]));
      } catch {
        abortUnresolvable(file);
      }
      fs.writeFileSync(file, merged);
      git(['add', '--', file]);
      process.stdout.write(`[fx-core] kept both sides' releases in ${file}\n`);
      continue;
    }

    fs.writeFileSync(file, git(['show', `:3:${file}`]));
    git(['add', '--', file]);
    process.stdout.write(`[fx-core] resolved ${file} in favour of ${source}\n`);
  }
}

const currentBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
if (currentBranch !== target) {
  fail(`promote ${source} to ${target} from a checkout of ${target}, not ` + `${currentBranch}`);
}

const dirty = git(['status', '--porcelain']).trim();
if (dirty) {
  fail(`working tree is not clean; commit or stash these files first:\n${dirty}`);
}

git(
  [
    'fetch',
    '--no-recurse-submodules',
    '--tags',
    'origin',
    `+refs/heads/${source}:refs/remotes/origin/${source}`,
    `+refs/heads/${target}:refs/remotes/origin/${target}`,
  ],
  { stdio: 'inherit' },
);

const sourceRef = `origin/${source}`;
const targetRef = `origin/${target}`;

if (git(['rev-parse', 'HEAD']).trim() !== git(['rev-parse', targetRef]).trim()) {
  fail(`${target} is not at ${targetRef}; update it first (git pull --ff-only) ` + 'and run the promotion again');
}

try {
  git(['merge-base', '--is-ancestor', sourceRef, 'HEAD']);
  process.stdout.write(`[fx-core] ${target} already contains ${sourceRef}; nothing to promote\n`);
  process.exit(0);
} catch {
  // The source channel has commits the target lacks.
}

const message = `chore: promote ${source} to ${target}`;

// Resolutions must come from this script, not from cached `rerere` entries
// that could replay an older (and lossy) changelog resolution.
try {
  git(['-c', 'rerere.enabled=false', 'merge', '--no-ff', '-m', message, sourceRef], { stdio: 'inherit' });
} catch (error) {
  if (!mergeInProgress()) throw error;
  resolveRegeneratedConflicts();
  git(['commit', '--no-edit'], { stdio: 'inherit' });
}

process.stdout.write(
  `[fx-core] ${target} now includes ${source}; push it to release:\n` + `[fx-core]   git push origin ${target}\n`,
);
