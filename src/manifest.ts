/**
 * Build manifests and archive verification.
 *
 * A manifest records the archive hash, every entry hash and the compiled
 * project summary. It contains no timestamps, so the same project produces the
 * same manifest every time. `verifyBuild` checks an archive against a manifest
 * and names each missing, extra or changed entry.
 */
import { unpackProject } from './archive.js';
import { parseExtendedJson } from './extended-json.js';
import { productName, productVersion } from './brand.js';
import { sha256 } from './sha256.js';
import type { ProjectJson } from './types.js';

export interface BuildManifestFile {
  path: string;
  sha256: string;
  size: number;
}

export interface BuildManifestProject {
  sha256: string;
  targets: string[];
  blocks: number;
  extensions: string[];
}

export interface BuildManifest {
  version: 1;
  archive: { sha256: string; size: number };
  files: BuildManifestFile[];
  project: BuildManifestProject;
  sources?: Record<string, string>;
  stableIds?: boolean;
  generator: { name: string; version: string };
}

export interface CreateBuildManifestOptions {
  project?: ProjectJson;
  sources?: Array<{ path: string; text: string }>;
  stableIds?: boolean;
  generator?: { name: string; version: string };
}

export interface BuildVerificationMismatch {
  path: string;
  kind: 'missing' | 'extra' | 'changed' | 'size';
  expected?: string | null;
  actual?: string | null;
  expectedSize?: number;
  actualSize?: number;
}

export interface BuildVerificationResult {
  ok: boolean;
  reasons: string[];
  mismatches: BuildVerificationMismatch[];
  archive: {
    ok: boolean;
    expected: string;
    actual: string;
    expectedSize: number;
    actualSize: number;
  };
  files: {
    ok: boolean;
    expected: number;
    actual: number;
  };
}

function projectSummary(project: ProjectJson, projectBytes: Uint8Array | null): BuildManifestProject {
  const targets = Array.isArray(project.targets) ? project.targets : [];
  let blocks = 0;
  for (const target of targets as any[]) {
    if (target?.blocks && typeof target.blocks === 'object') blocks += Object.keys(target.blocks).length;
  }
  return {
    sha256: projectBytes ? sha256(projectBytes) : sha256(JSON.stringify(project)),
    targets: targets.map((target: any) => String(target?.name ?? '')),
    blocks,
    extensions: (project.extensions ?? []).map(String),
  };
}

/** Create a deterministic manifest for a packed project archive. */
export async function createBuildManifest(
  archive: Uint8Array,
  options: CreateBuildManifestOptions = {},
): Promise<BuildManifest> {
  if (!(archive instanceof Uint8Array)) throw new TypeError('createBuildManifest expects a Uint8Array archive');
  const unpacked = await unpackProject(archive);
  const projectBytes = unpacked.get('project.json') ?? null;
  if (!projectBytes) throw new Error('Not a Scratch project archive: missing project.json');
  let project = options.project;
  if (!project) {
    project = parseExtendedJson(new TextDecoder().decode(projectBytes)) as ProjectJson;
  }
  const files: BuildManifestFile[] = [...unpacked.entries()]
    .map(([path, bytes]) => ({
      path,
      sha256: sha256(bytes),
      size: bytes.length,
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const manifest: BuildManifest = {
    version: 1,
    archive: { sha256: sha256(archive), size: archive.length },
    files,
    project: projectSummary(project, projectBytes),
    generator: options.generator ?? {
      name: productName(),
      version: productVersion(),
    },
  };
  if (options.stableIds !== undefined) manifest.stableIds = options.stableIds;
  if (options.sources?.length) {
    const sources: Record<string, string> = {};
    for (const source of [...options.sources].sort((left, right) =>
      left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
    )) {
      sources[source.path] = sha256(source.text);
    }
    manifest.sources = sources;
  }
  return manifest;
}

/** Check an archive against a manifest and describe every mismatch. */
export async function verifyBuild(archive: Uint8Array, manifest: BuildManifest): Promise<BuildVerificationResult> {
  const reasons: string[] = [];
  const mismatches: BuildVerificationMismatch[] = [];
  if (!(archive instanceof Uint8Array)) throw new TypeError('verifyBuild expects a Uint8Array archive');
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files))
    throw new TypeError('verifyBuild expects a manifest from createBuildManifest');

  const actualArchiveHash = sha256(archive);
  const actualArchiveSize = archive.length;
  const expectedArchiveHash = String(manifest.archive?.sha256 ?? '');
  const expectedArchiveSize = Number(manifest.archive?.size ?? 0);
  const archiveOk = actualArchiveHash === expectedArchiveHash && actualArchiveSize === expectedArchiveSize;
  if (!archiveOk) reasons.push(`Archive hash differs: expected ${expectedArchiveHash}, found ${actualArchiveHash}`);

  const actualFiles = await unpackProject(archive);
  const actualNames = new Set(actualFiles.keys());
  const expectedNames = new Set(manifest.files.map((entry) => entry.path));

  for (const expected of manifest.files) {
    const bytes = actualFiles.get(expected.path);
    if (!bytes) {
      mismatches.push({
        path: expected.path,
        kind: 'missing',
        expected: expected.sha256,
        actual: null,
      });
      reasons.push(`Missing archive entry ${JSON.stringify(expected.path)}`);
      continue;
    }
    const actualHash = sha256(bytes);
    if (bytes.length !== expected.size) {
      mismatches.push({
        path: expected.path,
        kind: 'size',
        expected: expected.sha256,
        actual: actualHash,
        expectedSize: expected.size,
        actualSize: bytes.length,
      });
      reasons.push(
        `Archive entry ${JSON.stringify(expected.path)} size differs: expected ${expected.size}, found ${bytes.length}`,
      );
    }
    if (actualHash !== expected.sha256) {
      mismatches.push({
        path: expected.path,
        kind: 'changed',
        expected: expected.sha256,
        actual: actualHash,
      });
      reasons.push(
        `Archive entry ${JSON.stringify(expected.path)} hash differs: expected ${expected.sha256}, found ${actualHash}`,
      );
    }
  }

  for (const name of actualNames) {
    if (expectedNames.has(name)) continue;
    const bytes = actualFiles.get(name) as Uint8Array;
    mismatches.push({
      path: name,
      kind: 'extra',
      expected: null,
      actual: sha256(bytes),
      actualSize: bytes.length,
    });
    reasons.push(`Unexpected archive entry ${JSON.stringify(name)}`);
  }

  const filesOk = mismatches.length === 0 && manifest.files.length === actualFiles.size;
  return {
    ok: archiveOk && filesOk && reasons.length === 0,
    reasons,
    mismatches,
    archive: {
      ok: archiveOk,
      expected: expectedArchiveHash,
      actual: actualArchiveHash,
      expectedSize: expectedArchiveSize,
      actualSize: actualArchiveSize,
    },
    files: {
      ok: filesOk,
      expected: manifest.files.length,
      actual: actualFiles.size,
    },
  };
}
