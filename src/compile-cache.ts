/**
 * Liquid Compile cache records, keys and in-memory storage.
 *
 * The cache stores JSON payloads behind a small async store interface. The
 * browser-safe core ships only the memory store. Node hosts add a disk store.
 * Every record is schema-checked after parsing; cache data is never trusted.
 */
import { decodeBase64Bytes, encodeBase64Bytes } from './base64.js';
import { sha256 } from './sha256.js';
import type { AssetDependency, GlobalInterfaceEntry, TargetBroadcast } from './compiler.js';
import type { SourceMap } from './source-map.js';
import type { Node, ProjectTarget } from './types.js';

/** Bump when record shapes or compiler semantics change. */
export const COMPILE_CACHE_FORMAT = 1;
/** Bump when compiler output changes without an Fx version change. */
export const COMPILER_ABI_VERSION = 1;

export interface CompileCacheStore {
  get(key: string): Promise<unknown> | unknown;
  set(key: string, value: unknown): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  prune?(keys: Iterable<string>): Promise<void> | void;
  clear?(): Promise<void> | void;
  /** True when values can be kept as objects without JSON serialization. */
  structured?: boolean;
}

export interface CompileCacheStats {
  enabled: boolean;
  fileHits: number;
  fileMisses: number;
  targetHits: number;
  targetMisses: number;
  reusedTargets: string[];
  recompiledTargets: string[];
  recompileReasons: Record<string, string>;
  cacheErrors: number;
}

export function createCompileCacheStats(enabled = true): CompileCacheStats {
  return {
    enabled,
    fileHits: 0,
    fileMisses: 0,
    targetHits: 0,
    targetMisses: 0,
    reusedTargets: [],
    recompiledTargets: [],
    recompileReasons: {},
    cacheErrors: 0,
  };
}

/** Bounded-free in-memory store used by sessions, editors and `fx dev`. */
export class MemoryCompileCache implements CompileCacheStore {
  readonly structured = true;
  private entries = new Map<string, unknown>();

  get(key: string): unknown {
    return this.entries.get(key) ?? null;
  }

  set(key: string, value: unknown): void {
    this.entries.set(key, value);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  prune(keys: Iterable<string>): void {
    const live = new Set(keys);
    for (const key of [...this.entries.keys()]) {
      if (!live.has(key)) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  keys(): string[] {
    return [...this.entries.keys()].sort();
  }
}

/** Canonical JSON used for keys and hashes. */
export function stableSerialize(value: unknown, seen = new Set<unknown>()): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'function') return '[function]';
  if (typeof value === 'bigint') return `${String(value)}n`;
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Uint8Array) return `bytes:${sha256(value)}`;
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item, seen)).join(',')}]`;
  if (typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => typeof item !== 'function')
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item, seen)}`);
    seen.delete(value);
    return `{${entries.join(',')}}`;
  }
  return String(value);
}

/** SHA-256 of the canonical form of a value. */
export function stableHash(value: unknown): string {
  return sha256(stableSerialize(value));
}

export interface CachedFileRecord {
  version: 1;
  path: string;
  sourceHash: string;
  ast: Node;
}

export interface CachedAssetRecord {
  version: 1;
  sha256: string;
  base64: string;
}

export interface CachedTargetDependencies {
  globals: Record<string, string>;
  extensions: Record<string, string>;
  assets: AssetDependency[];
}

export interface CachedTargetRecord {
  version: 1;
  target: { kind: 'stage' | 'sprite'; name: string };
  targetJson: ProjectTarget;
  sourceMap: SourceMap;
  globals: GlobalInterfaceEntry[];
  broadcasts: TargetBroadcast[];
  monitors: any[];
  warnings: string[];
  requiredExtensions: string[];
  extensionsUsed: string[];
  globalDependencies: string[];
  /** md5ext -> SHA-256 content hash of the asset bytes. */
  assetKeys: Record<string, string>;
  dependencies: CachedTargetDependencies;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isCachedFileRecord(value: unknown): value is CachedFileRecord {
  if (!isPlainObject(value) || value.version !== 1) return false;
  if (typeof value.path !== 'string' || typeof value.sourceHash !== 'string') return false;
  return isPlainObject(value.ast) && value.ast.type === 'Program';
}

export function isCachedAssetRecord(value: unknown): value is CachedAssetRecord {
  if (!isPlainObject(value) || value.version !== 1) return false;
  if (typeof value.sha256 !== 'string' || typeof value.base64 !== 'string') return false;
  const bytes = decodeAssetBytes(value.base64);
  return Boolean(bytes) && sha256(bytes as Uint8Array) === value.sha256;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isCachedProjectTarget(value: unknown): value is ProjectTarget {
  if (!isPlainObject(value)) return false;
  if (typeof value.isStage !== 'boolean' || typeof value.name !== 'string') return false;
  if (!isPlainObject(value.variables) || !isPlainObject(value.lists) || !isPlainObject(value.broadcasts)) {
    return false;
  }
  if (!isPlainObject(value.blocks) || !isPlainObject(value.comments)) return false;
  if (!Array.isArray(value.costumes) || !Array.isArray(value.sounds)) return false;
  if (typeof value.layerOrder !== 'number' || typeof value.currentCostume !== 'number') return false;
  for (const block of Object.values(value.blocks)) {
    if (!isPlainObject(block) || typeof block.opcode !== 'string') return false;
  }
  for (const comment of Object.values(value.comments)) {
    if (!isPlainObject(comment) || typeof comment.text !== 'string') return false;
  }
  return true;
}

export function isCachedTargetRecord(value: unknown): value is CachedTargetRecord {
  if (!isPlainObject(value) || value.version !== 1) return false;
  if (!isPlainObject(value.target) || !isCachedProjectTarget(value.targetJson)) return false;
  if (value.target.kind !== 'stage' && value.target.kind !== 'sprite') return false;
  if (typeof value.target.name !== 'string') return false;
  if (!isPlainObject(value.sourceMap) || !isPlainObject(value.sourceMap.blocks)) return false;
  for (const location of Object.values(value.sourceMap.blocks)) {
    if (!isPlainObject(location) || typeof location.file !== 'string' || typeof location.line !== 'number')
      return false;
  }
  if (!Array.isArray(value.globals) || !Array.isArray(value.broadcasts)) return false;
  if (
    value.globals.some(
      (entry: any) =>
        !isPlainObject(entry) ||
        (entry.kind !== 'var' && entry.kind !== 'list') ||
        typeof entry.id !== 'string' ||
        typeof entry.name !== 'string',
    )
  ) {
    return false;
  }
  if (
    value.broadcasts.some(
      (entry: any) => !isPlainObject(entry) || typeof entry.name !== 'string' || typeof entry.id !== 'string',
    )
  ) {
    return false;
  }
  if (!Array.isArray(value.monitors) || !isStringArray(value.warnings)) return false;
  if (!isStringArray(value.requiredExtensions) || !isStringArray(value.extensionsUsed)) return false;
  if (!isStringArray(value.globalDependencies)) return false;
  if (!isPlainObject(value.assetKeys)) return false;
  if (Object.values(value.assetKeys).some((key) => typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key))) {
    return false;
  }
  if (!isPlainObject(value.dependencies)) return false;
  if (!isPlainObject(value.dependencies.globals) || !isPlainObject(value.dependencies.extensions)) return false;
  for (const map of [value.dependencies.globals, value.dependencies.extensions]) {
    if (Object.values(map).some((entry) => typeof entry !== 'string')) return false;
  }
  if (!Array.isArray(value.dependencies.assets)) return false;
  if (
    value.dependencies.assets.some(
      (entry: any) =>
        !isPlainObject(entry) ||
        (entry.file !== null && typeof entry.file !== 'string') ||
        typeof entry.path !== 'string' ||
        typeof entry.hash !== 'string',
    )
  ) {
    return false;
  }
  return true;
}

export function encodeAssetBytes(bytes: Uint8Array): string {
  return encodeBase64Bytes(bytes);
}

export function decodeAssetBytes(base64: string): Uint8Array | null {
  try {
    return decodeBase64Bytes(base64);
  } catch {
    return null;
  }
}

/** Safe cache access with schema checks and corruption cleanup. */
export class CacheAccess {
  readonly store: CompileCacheStore | null;
  readonly stats: CompileCacheStats;
  readonly usedKeys = new Set<string>();
  private writes = new Map<string, Promise<void>>();

  constructor(store: CompileCacheStore | null, stats: CompileCacheStats) {
    this.store = store;
    this.stats = stats;
  }

  get enabled(): boolean {
    return this.store !== null;
  }

  private recordError(): void {
    this.stats.cacheErrors += 1;
  }

  async read<T>(key: string, validate: (value: unknown) => value is T): Promise<T | null> {
    if (!this.store) return null;
    this.usedKeys.add(key);
    let raw: unknown;
    try {
      raw = await this.store.get(key);
    } catch {
      this.recordError();
      return null;
    }
    if (raw == null) return null;
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
      try {
        parsed = JSON.parse(raw);
      } catch {
        await this.remove(key);
        return null;
      }
    }
    if (!validate(parsed)) {
      await this.remove(key);
      return null;
    }
    return parsed;
  }

  async write(key: string, value: unknown): Promise<void> {
    if (!this.store) return;
    this.usedKeys.add(key);
    const raw = this.store.structured ? value : JSON.stringify(value);
    const previous = this.writes.get(key) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          await this.store?.set(key, raw);
        } catch {
          this.recordError();
        }
      });
    this.writes.set(key, next);
    await next;
  }

  async remove(key: string): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.delete(key);
    } catch {
      this.recordError();
    }
  }

  async flush(): Promise<void> {
    await Promise.all([...this.writes.values()]);
  }
}
