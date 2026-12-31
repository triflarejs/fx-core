/**
 * Incremental pure project session.
 *
 * A session owns a mutable virtual file set and caches compile, build and
 * check results by input signature. Updating a test or run file leaves the
 * build cache valid; updating a project source or config recompiles, while
 * unchanged sources are re-used through the shared parse cache.
 */
import {
  buildProject,
  checkProject,
  compileProject,
  type CompileProjectResult,
  type ProjectOperationOptions,
} from './project-api.js';
import {
  createProjectFileSet,
  normalizeProjectPath,
  projectRelativePath,
  type FileSet,
  type ProjectFileInput,
} from './project-files.js';
import { matchesTestPattern } from './test/pattern.js';
import { DEFAULT_TEST_PATTERN } from './test/pattern.js';
import { DEFAULT_RUN_PATTERN } from './run/pattern.js';
import { sha256 } from './sha256.js';
import type { ParseCache } from './source-resolution.js';
import { MemoryCompileCache, type CompileCacheStore } from './compile-cache.js';

export interface ProjectSessionUpdate {
  changed: string[];
  removed: string[];
  /** True when the update can change the compiled build. */
  affected: boolean;
  version: number;
}

export interface ProjectSessionStats {
  compileCalls: number;
  compileHits: number;
  buildCalls: number;
  buildHits: number;
  checkCalls: number;
  checkHits: number;
  targetHits: number;
  targetMisses: number;
  reusedTargets: string[];
  recompiledTargets: string[];
}

export type BuildProjectResult = Awaited<ReturnType<typeof buildProject>>;
export type CheckProjectResult = Awaited<ReturnType<typeof checkProject>>;

export interface ProjectSession {
  readonly files: string[];
  readonly version: number;
  readonly stats: ProjectSessionStats;
  update(changes: FileSet): ProjectSessionUpdate;
  remove(paths: string[]): ProjectSessionUpdate;
  replace(files: FileSet): ProjectSessionUpdate;
  snapshot(): ProjectFileInput[];
  compile(): Promise<CompileProjectResult>;
  build(): Promise<BuildProjectResult>;
  check(): Promise<CheckProjectResult>;
  invalidate(): void;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
}

function isTestOrRunPath(path: string): boolean {
  const relative = projectRelativePath(path);
  return matchesTestPattern(relative, DEFAULT_TEST_PATTERN) || matchesTestPattern(relative, DEFAULT_RUN_PATTERN);
}

function stableSerialize(value: unknown, seen = new Set<unknown>()): string {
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

function optionSignature(options: ProjectOperationOptions): string {
  const relevant: Record<string, unknown> = {};
  for (const key of [
    'stableIds',
    'security',
    'trustedExtensions',
    'catalog',
    'extensionUrls',
    'projectConfig',
    'fxConfig',
    'useConfigFile',
    'testPattern',
    'runPattern',
    'runMode',
    'source',
    'sources',
    'path',
    'include',
    'exclude',
    'libraries',
  ]) {
    const value = (options as Record<string, unknown>)[key];
    if (value !== undefined) relevant[key] = value;
  }
  return sha256(stableSerialize(relevant));
}

function ingest(target: Map<string, Uint8Array>, input: FileSet): { changed: string[]; removed: string[] } {
  const { fs, paths } = createProjectFileSet(input);
  const changed: string[] = [];
  for (const path of paths) {
    const bytes = fs.readBytes(path);
    const previous = target.get(path);
    if (previous && bytesEqual(previous, bytes)) continue;
    target.set(path, Uint8Array.from(bytes));
    changed.push(path);
  }
  return { changed, removed: [] };
}

/**
 * Create an incremental session over a virtual project file set.
 * The session is pure: it owns copies of the file bytes and never touches the
 * host filesystem.
 */
export function createProjectSession(files: FileSet, options: ProjectOperationOptions = {}): ProjectSession {
  const stored = new Map<string, Uint8Array>();
  ingest(stored, files);
  const parseCache: ParseCache = options.parseCache ?? new Map();
  const artifactCache: CompileCacheStore = options.cache ?? new MemoryCompileCache();
  const sessionOptions: ProjectOperationOptions = { ...options, parseCache, cache: artifactCache };
  const optionsKey = optionSignature(options);
  const stats: ProjectSessionStats = {
    compileCalls: 0,
    compileHits: 0,
    buildCalls: 0,
    buildHits: 0,
    checkCalls: 0,
    checkHits: 0,
    targetHits: 0,
    targetMisses: 0,
    reusedTargets: [],
    recompiledTargets: [],
  };
  const noteCache = (result: {
    cache?: { targetHits: number; targetMisses: number; reusedTargets: string[]; recompiledTargets: string[] };
  }) => {
    if (!result.cache) return;
    stats.targetHits += result.cache.targetHits;
    stats.targetMisses += result.cache.targetMisses;
    for (const target of result.cache.reusedTargets)
      if (!stats.reusedTargets.includes(target)) stats.reusedTargets.push(target);
    for (const target of result.cache.recompiledTargets)
      if (!stats.recompiledTargets.includes(target)) stats.recompiledTargets.push(target);
  };
  let version = 1;
  let compileCache: { signature: string; result: CompileProjectResult } | null = null;
  let buildCache: { signature: string; result: BuildProjectResult } | null = null;
  let checkCache: { signature: string; result: CheckProjectResult } | null = null;

  const relativePaths = (): string[] => [...stored.keys()].map(projectRelativePath).sort();

  const snapshot = (): ProjectFileInput[] =>
    [...stored.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([path, bytes]) => ({
        path: projectRelativePath(path),
        bytes,
      }));

  const signature = (includeTests: boolean): string => {
    const entries = [...stored.entries()]
      .filter(([path]) => includeTests || !isTestOrRunPath(path))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([path, bytes]) => `${path}:${sha256(bytes)}`);
    return sha256(`${optionsKey}\n${entries.join('\n')}`);
  };

  const clearBuildCaches = () => {
    compileCache = null;
    buildCache = null;
  };

  const applyUpdate = (changes: FileSet | null, removePaths: string[] = [], replace = false): ProjectSessionUpdate => {
    let changed: string[] = [];
    let removed: string[] = [];
    if (changes) {
      const result = ingest(stored, changes);
      changed = result.changed;
      if (replace) {
        const incoming = new Set(createProjectFileSet(changes).paths);
        for (const path of [...stored.keys()]) {
          if (incoming.has(path)) continue;
          stored.delete(path);
          removed.push(path);
          parseCache.delete(path);
        }
      }
    }
    for (const raw of removePaths) {
      const path = normalizeProjectPath(raw);
      if (!stored.has(path)) continue;
      stored.delete(path);
      parseCache.delete(path);
      removed.push(path);
    }
    changed = changed.map(projectRelativePath).sort();
    removed = removed.map(projectRelativePath).sort();
    const affectedPaths = [...changed, ...removed];
    for (const path of affectedPaths) parseCache.delete(`/${path}`);
    const affected = affectedPaths.some((path) => !isTestOrRunPath(path));
    if (changed.length > 0 || removed.length > 0) {
      version += 1;
      checkCache = null;
      if (affected) clearBuildCaches();
    }
    return { changed, removed, affected, version };
  };

  return {
    get files() {
      return relativePaths();
    },
    get version() {
      return version;
    },
    stats,
    update(changes: FileSet) {
      return applyUpdate(changes);
    },
    remove(paths: string[]) {
      return applyUpdate(null, paths);
    },
    replace(next: FileSet) {
      return applyUpdate(next, [], true);
    },
    snapshot,
    async compile() {
      stats.compileCalls += 1;
      const key = signature(false);
      if (compileCache && compileCache.signature === key) {
        stats.compileHits += 1;
        return compileCache.result;
      }
      const result = await compileProject(snapshot(), sessionOptions);
      noteCache(result);
      compileCache = { signature: key, result };
      return result;
    },
    async build() {
      stats.buildCalls += 1;
      const key = signature(false);
      if (buildCache && buildCache.signature === key) {
        stats.buildHits += 1;
        return buildCache.result;
      }
      const result = await buildProject(snapshot(), sessionOptions);
      noteCache(result);
      buildCache = { signature: key, result };
      return result;
    },
    async check() {
      stats.checkCalls += 1;
      const key = signature(true);
      if (checkCache && checkCache.signature === key) {
        stats.checkHits += 1;
        return checkCache.result;
      }
      const result = await checkProject(snapshot(), sessionOptions);
      checkCache = { signature: key, result };
      return result;
    },
    invalidate() {
      compileCache = null;
      buildCache = null;
      checkCache = null;
      parseCache.clear();
      try {
        void artifactCache.clear?.();
      } catch {
        // Cache cleanup must not make invalidation fail.
      }
    },
  };
}
