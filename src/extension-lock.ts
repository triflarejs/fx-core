/**
 * `fx.lock` parsing and SHA-256 verification for vendored extensions.
 *
 * The lock is JSON (also valid YAML):
 * `{ version: 1, extensions: { name: { source, file, sha256, ... } } }`.
 */
import * as yaml from 'js-yaml';
import type { ProjectFs } from './fs.js';
import { joinPath } from './paths.js';
import { sha256 } from './sha256.js';

export const LOCK_FILENAME = 'fx.lock';
export const LOCK_VERSION = 1;

export class ExtensionLockError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExtensionLockError';
  }
}

function normalizeEntry(name: string, raw: any) {
  const source = raw.source ?? raw.url ?? raw.sourcePath ?? raw.source_path;
  const file = raw.file ?? raw.vendored ?? raw.vendorFile ?? raw.vendor_path;
  return {
    name: String(raw.name ?? name),
    source: source == null ? null : String(source),
    file: file == null ? null : String(file).replace(/\\/g, '/'),
    sha256: raw.sha256 ?? raw.hash ?? raw.integrity ?? null,
    remote: raw.remote != null ? Boolean(raw.remote) : undefined,
    local: raw.local != null ? Boolean(raw.local) : undefined,
    volatile: raw.volatile != null ? Boolean(raw.volatile) : undefined,
    fetched: raw.fetched ?? raw.time ?? raw.installedAt ?? null,
    capabilities: raw.capabilities ?? null,
  };
}

export interface ExtensionLock {
  version: number;
  extensions: Record<string, any>;
  path: string;
}

/** Read `fx.lock` from a virtual file set. A missing file is an empty lock. */
export function readLock(fs: ProjectFs, configDir = '/'): ExtensionLock {
  const file = joinPath(configDir, LOCK_FILENAME);
  if (!fs.exists(file)) return { version: LOCK_VERSION, extensions: {}, path: file };
  let parsed: any;
  try {
    parsed = yaml.load(fs.readText(file)) ?? {};
  } catch (error) {
    throw new ExtensionLockError(`Could not read ${LOCK_FILENAME}: ${(error as Error).message}`, { cause: error });
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed))
    throw new ExtensionLockError(`${LOCK_FILENAME} must contain a mapping`);
  const extensions: Record<string, any> = {};
  const nested = parsed.extensions ?? parsed.vendor ?? parsed.entries;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    for (const [name, entry] of Object.entries(nested)) {
      if (entry && typeof entry === 'object') extensions[name] = normalizeEntry(name, entry);
    }
  } else {
    for (const [name, entry] of Object.entries(parsed)) {
      if (['version', 'lockfileVersion', 'schema'].includes(name)) continue;
      if (
        entry &&
        typeof entry === 'object' &&
        ['source', 'url', 'path', 'file', 'sha256', 'hash', 'integrity'].some((key) => Object.hasOwn(entry, key))
      )
        extensions[name] = normalizeEntry(name, entry);
    }
  }
  return {
    version: Number(parsed.version ?? parsed.lockfileVersion ?? LOCK_VERSION),
    extensions,
    path: file,
  };
}

/** Check bytes against a lock entry's SHA-256. */
export function verifyLockHash(
  lock: ExtensionLock,
  name: string,
  bytes: Uint8Array,
): { ok: boolean; expected: string | null; actual: string } {
  const actual = sha256(bytes);
  const expected = lock.extensions[name]?.sha256 ?? null;
  return { ok: !expected || expected === actual, expected, actual };
}

export function lockEntryFor(lock: ExtensionLock, aliases: string[]): { name: string; entry: any } | null {
  for (const name of aliases) {
    if (lock.extensions[name]) return { name, entry: lock.extensions[name] };
  }
  return null;
}

/** Find the lock entry for a resolved extension or an extension name. */
export function lockEntryForExtension(lock: ExtensionLock, extension: any): { name: string; entry: any } | null {
  if (typeof extension === 'string') return lockEntryFor(lock, [extension]);
  const aliases = [extension?.id, extension?.name, extension?.label, extension?.source, extension?.url, extension?.file]
    .filter((value) => value != null && value !== '')
    .map(String);
  return lockEntryFor(lock, aliases);
}
