#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

// "There is no previous release, the next release version is 1.0.0-beta.1"
const NEXT_VERSION = /next release version is v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)/i;
// "npm error code E409" / "409 Conflict - PUT ...: package version already exists"
const DUPLICATE_PUBLISH = /\bE409\b|EPUBLISHCONFLICT|409 Conflict|package version already exists/i;

function run(command, args, { quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const collect = (stream, sink) => {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        output += chunk;
        if (!quiet) sink.write(chunk);
      });
    };
    collect(child.stdout, process.stdout);
    collect(child.stderr, process.stderr);
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

async function isPublished(name, version) {
  try {
    const { code, output } = await run('npm', ['view', `${name}@${version}`, 'version'], { quiet: true });
    return code === 0 && output.includes(version);
  } catch {
    return false;
  }
}

const { name } = JSON.parse(readFileSync('package.json', 'utf8'));

const { code, output } = await run('npx', ['semantic-release']);
if (code === 0) process.exit(0);

const version = output.match(NEXT_VERSION)?.[1];
if (!version || !DUPLICATE_PUBLISH.test(output) || !(await isPublished(name, version))) {
  process.exit(code ?? 1);
}

console.log(
  `::warning::${name}@${version} is already published; keeping the run green, but this attempt did not ` +
    'commit the version bump, create the tag or publish the release page. Publish a new commit to release again.',
);
console.log(`::notice::${name}@${version} already exists in the registry; treating the duplicate publish as success.`);
process.exit(0);
