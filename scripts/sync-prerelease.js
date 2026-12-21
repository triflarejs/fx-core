#!/usr/bin/env node
/**
 * Merge the latest stable release into a prerelease branch before release.
 *
 * semantic-release derives a prerelease version from the tags reachable from
 * the branch (`git tag --merged`). A stable release published on `latest` is
 * invisible to `alpha` and `beta` until `latest` is merged back into them, so
 * without this the branches keep numbering from their old baseline instead of
 * bumping the version that actually shipped.
 *
 * The merge is created locally and left for semantic-release to push together
 * with the release commit and tag. Conflicts are only accepted in the files
 * semantic-release rewrites, and any other conflict aborts the release so a
 * person resolves it. `CHANGELOG.md` keeps the release sections of both sides;
 * the version files keep the prerelease branch's copy, which semantic-release
 * overwrites anyway.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { mergeChangelogs } from './lib/changelog.js';

const STABLE_BRANCH = 'latest';
const PRERELEASE_BRANCHES = new Set(['alpha', 'beta']);
const CHANGELOG_FILE = 'CHANGELOG.md';
const REGENERATED_FILES = new Set([CHANGELOG_FILE, 'package.json', 'package-lock.json', 'product.yaml']);
// The identity semantic-release uses for its own release commit.
const IDENTITY = [
  '-c',
  'user.name=semantic-release-bot',
  '-c',
  'user.email=32174276+semantic-release-bot@users.noreply.github.com',
];

const branch = process.env.GITHUB_REF_NAME;

if (!branch || !PRERELEASE_BRANCHES.has(branch)) {
  process.stdout.write(`[fx-core] ${branch ?? 'unknown branch'} is not a prerelease branch; nothing to sync\n`);
  process.exit(0);
}

function git(args, options = {}) {
  // CI checkouts have no committed identity, and `git merge` refuses to create
  // its commit without one, so every command runs with the release bot's.
  return execFileSync('git', [...IDENTITY, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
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
  throw new Error(
    `[fx-core] cannot sync ${branch} with ${STABLE_BRANCH}; resolve these ` + `conflicts manually: ${files}`,
  );
}

/** Resolve conflicts in files semantic-release rewrites after this step. */
function resolveRegeneratedConflicts() {
  const conflicted = git(['diff', '--name-only', '--diff-filter=U'])
    .split('\n')
    .map((file) => file.trim())
    .filter(Boolean);
  const unexpected = conflicted.filter((file) => !REGENERATED_FILES.has(file));

  if (conflicted.length === 0 || unexpected.length > 0) {
    abortUnresolvable(unexpected.length > 0 ? unexpected.join(', ') : '(no conflicted files)');
  }

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-core-sync-'));
  try {
    for (const file of conflicted) {
      let stages;
      try {
        stages = [1, 2, 3].map((stage) => {
          const target = path.join(directory, `${stage}-${path.basename(file)}`);
          fs.writeFileSync(target, git(['show', `:${stage}:${file}`]));
          return target;
        });
      } catch {
        abortUnresolvable(file);
      }

      if (file === CHANGELOG_FILE) {
        try {
          fs.writeFileSync(
            file,
            mergeChangelogs(fs.readFileSync(stages[1], 'utf8'), fs.readFileSync(stages[2], 'utf8')),
          );
        } catch {
          abortUnresolvable(file);
        }
        git(['add', '--', file]);
        process.stdout.write(`[fx-core] kept both sides' releases in ${file}\n`);
        continue;
      }

      // Keep the prerelease branch's content at each conflict (its version
      // files are rewritten by semantic-release anyway) while still taking
      // non-conflicting changes from latest.
      const resolved = execFileSync('git', ['merge-file', '--ours', '--stdout', stages[1], stages[0], stages[2]], {
        maxBuffer: 64 * 1024 * 1024,
      });
      fs.writeFileSync(file, resolved);
      git(['add', '--', file]);
      process.stdout.write(`[fx-core] resolved ${file} in favour of ${branch}\n`);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

git(
  [
    'fetch',
    '--no-recurse-submodules',
    '--tags',
    'origin',
    `+refs/heads/${STABLE_BRANCH}:refs/remotes/origin/${STABLE_BRANCH}`,
  ],
  { stdio: 'inherit' },
);

const stableRef = `origin/${STABLE_BRANCH}`;

try {
  git(['merge-base', '--is-ancestor', stableRef, 'HEAD']);
  process.stdout.write(`[fx-core] ${branch} already contains ${stableRef}; nothing to sync\n`);
  process.exit(0);
} catch {
  // The stable release has commits this prerelease branch lacks.
}

const message = `chore: sync ${branch} with ${STABLE_BRANCH}`;

// Resolutions must always come from this script. With `rerere` enabled, git
// replays cached resolutions for these same conflicts and stages them as
// resolved, so the merges below never run.
try {
  git(['-c', 'rerere.enabled=false', 'merge', '--no-ff', '-m', message, stableRef], {
    stdio: 'inherit',
  });
} catch (error) {
  if (!mergeInProgress()) throw error;
  resolveRegeneratedConflicts();
  git(['commit', '--no-edit'], { stdio: 'inherit' });
}

process.stdout.write(`[fx-core] ${branch} now includes ${STABLE_BRANCH}\n`);
