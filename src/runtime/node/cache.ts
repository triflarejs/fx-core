/**
 * Node filesystem store for Liquid Compile.
 *
 * Layout: `<projectRoot>/.fx-cache/v1/<key>.json`.
 * Each entry is an envelope with a format version, key, payload and SHA-256.
 * Writes are atomic (temp file + rename). Reads verify the envelope and return
 * null on any error, deleting corrupt entries so the caller rebuilds them.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../../sha256.js';
import type { CompileCacheStore } from '../../compile-cache.js';

const STORE_FORMAT = 1;
const STORE_VERSION = 1;
const KEY_PATTERN = /^(?:file|target|asset)-[0-9a-f]{64}$/;
const MANIFEST = 'manifest.json';

export interface FileCompileCacheOptions {
  /** Cache folder under the project root. Defaults to `.fx-cache`. */
  directory?: string;
}

interface CacheEnvelope {
  format: number;
  key: string;
  sha256: string;
  payload: string;
}

let tempCounter = 0;

function isEnvelope(value: unknown): value is CacheEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return (
    raw.format === STORE_FORMAT &&
    typeof raw.key === 'string' &&
    typeof raw.sha256 === 'string' &&
    typeof raw.payload === 'string'
  );
}

export class FileCompileCache implements CompileCacheStore {
  readonly root: string;
  readonly cacheDir: string;
  readonly versionDir: string;
  private ready: Promise<boolean> | null = null;

  constructor(projectRoot: string, options: FileCompileCacheOptions = {}) {
    this.root = path.resolve(projectRoot);
    this.cacheDir = path.join(this.root, options.directory ?? '.fx-cache');
    this.versionDir = path.join(this.cacheDir, `v${STORE_VERSION}`);
  }

  private entryPath(key: string): string {
    return path.join(this.versionDir, `${key}.json`);
  }

  private validKey(key: string): boolean {
    return KEY_PATTERN.test(key);
  }

  private async writeAtomic(file: string, data: string): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    tempCounter += 1;
    const temp = `${file}.${process.pid}.${tempCounter}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await fs.writeFile(temp, data, 'utf8');
      await fs.rename(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async initialize(): Promise<boolean> {
    try {
      let reset = false;
      try {
        const manifest = JSON.parse(await fs.readFile(path.join(this.versionDir, MANIFEST), 'utf8'));
        if (
          !manifest ||
          typeof manifest !== 'object' ||
          manifest.format !== STORE_FORMAT ||
          manifest.version !== STORE_VERSION
        ) {
          reset = true;
        }
      } catch {
        // A missing or unreadable manifest means the version folder cannot be trusted.
        reset = true;
      }
      if (reset) {
        await fs.rm(this.versionDir, { recursive: true, force: true });
        await fs.mkdir(this.versionDir, { recursive: true });
        await this.writeAtomic(
          path.join(this.versionDir, MANIFEST),
          JSON.stringify({ format: STORE_FORMAT, version: STORE_VERSION }),
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  private ensureReady(): Promise<boolean> {
    if (!this.ready) this.ready = this.initialize();
    return this.ready;
  }

  async get(key: string): Promise<string | null> {
    if (!this.validKey(key)) return null;
    if (!(await this.ensureReady())) return null;
    const file = this.entryPath(key);
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isEnvelope(parsed) || parsed.key !== key) throw new Error('cache envelope mismatch');
      if (sha256(parsed.payload) !== parsed.sha256) throw new Error('cache checksum mismatch');
      return parsed.payload;
    } catch {
      await fs.rm(file, { force: true }).catch(() => undefined);
      return null;
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    if (!this.validKey(key)) throw new Error(`Invalid cache key: ${key}`);
    if (typeof value !== 'string') throw new Error('Disk compile cache expects serialized string values');
    if (!(await this.ensureReady())) throw new Error('Compile cache is not writable');
    const envelope: CacheEnvelope = {
      format: STORE_FORMAT,
      key,
      sha256: sha256(value),
      payload: value,
    };
    await this.writeAtomic(this.entryPath(key), JSON.stringify(envelope));
  }

  async delete(key: string): Promise<void> {
    if (!this.validKey(key)) return;
    if (!(await this.ensureReady())) return;
    await fs.rm(this.entryPath(key), { force: true });
  }

  async prune(keys: Iterable<string>): Promise<void> {
    const live = new Set([...keys].filter((key) => this.validKey(key)));
    if (!(await this.ensureReady())) return;
    const names = await fs.readdir(this.versionDir);
    for (const name of names) {
      if (!name.endsWith('.json') || name === MANIFEST) continue;
      const key = name.slice(0, -'.json'.length);
      if (live.has(key)) continue;
      await fs.rm(path.join(this.versionDir, name), { force: true });
    }
  }

  async clear(): Promise<void> {
    this.ready = null;
    await fs.rm(this.versionDir, { recursive: true, force: true });
  }
}

/** Open `.fx-cache/` for a project root. */
export function createFileCompileCache(projectRoot: string, options: FileCompileCacheOptions = {}): FileCompileCache {
  return new FileCompileCache(projectRoot, options);
}
