/**
 * Public project, lint, config and archive helpers.
 *
 * Every function takes a virtual file set and returns data. No function reads
 * the host filesystem, prints output, or depends on a terminal.
 */
import { configFilename, productVersion, sourceExtension } from './brand.js';
import { Compiler } from './compiler.js';
import type { AssetDependency, CompiledTargetResult, CompileTargetSpec, GlobalInterfaceEntry } from './compiler.js';
import {
  CacheAccess,
  COMPILE_CACHE_FORMAT,
  COMPILER_ABI_VERSION,
  createCompileCacheStats,
  decodeAssetBytes,
  encodeAssetBytes,
  isCachedAssetRecord,
  isCachedFileRecord,
  isCachedTargetRecord,
  stableHash,
  type CachedTargetRecord,
  type CompileCacheStats,
  type CompileCacheStore,
} from './compile-cache.js';
import { decompileProject as decompileJson } from './decompiler.js';
import {
  DEFAULT_FX,
  DEFAULT_PROJECT,
  DEFAULT_SECURITY,
  DEFAULT_VENDOR_DIR,
  loadConfigFrom,
  normalizeProject,
  normalizeSecurity,
  parseConfig,
  type SecuritySettings,
} from './config.js';
import { inspectExtension } from './extensions.js';
import { readExtensionDataUri } from './extensions.js';
import { rewriteExtensionUrl } from './extension-urls.js';
import type { ProjectFs } from './fs.js';
import { lintSources as lintAnalyze } from './lint/analyze.js';
import { lintSources as lintProject } from './linter.js';
import { dirname, isAbsolutePath, joinPath, normalizePath, resolvePath } from './paths.js';
import { parse } from './parser.js';
import { mergePrograms } from './project.js';
import { mountLibraries, resolveSourceEntries, type LibrariesOption, type ParseCache } from './source-resolution.js';
import { loadProjectCatalog } from './project-catalog.js';
import { createProjectFileSet, normalizeProjectPath, projectRelativePath, type FileSet } from './project-files.js';
import { DEFAULT_TEST_PATTERN } from './test/pattern.js';
import { DEFAULT_RUN_PATTERN } from './run/pattern.js';
import { packProject, unpackProject } from './archive.js';
import { parseExtendedJson } from './extended-json.js';
import { applyFixes } from './lint/analyze.js';
import { parseTests } from './test/parse.js';
import { discoverTests } from './test/discover.js';
import { discoverRuns } from './run/discover.js';
import { parseRuns } from './run/parse.js';
import type { ProjectJson, Node } from './types.js';
import type { SourceMap } from './source-map.js';
import { createBuildManifest, type BuildManifest } from './manifest.js';
import { createTimingCollector, nowMs, type CompileTimingListener, type CompileTimings } from './timing.js';
import { sha256 } from './sha256.js';

export interface ProjectDiagnostic {
  severity: 'error' | 'warning';
  code: string;
  ruleId?: string;
  message: string;
  file?: string | null;
  line?: number;
  column?: number;
  [key: string]: any;
}

export interface ProjectOperationOptions {
  stableIds?: boolean;
  security?: Partial<SecuritySettings>;
  trustedExtensions?: string[];
  fetch?: typeof fetch;
  fetchImpl?: typeof fetch;
  catalog?: Record<string, any>;
  extensionUrls?: Record<string, string>;
  projectConfig?: Record<string, any>;
  fxConfig?: Record<string, any>;
  useConfigFile?: boolean;
  testPattern?: string | null;
  runPattern?: string | null;
  runMode?: boolean;
  source?: string;
  sources?: Array<string | { path?: string; file?: string; text?: string; source?: string }>;
  path?: string;
  include?: string[];
  exclude?: string[];
  /** External library projects available to `include` and `fx.libraries`. */
  libraries?: LibrariesOption;
  /** Internal: parsed-source cache shared by sessions. */
  parseCache?: ParseCache;
  /** Collect per-stage compile timings. Never changes compiled output. */
  timings?: boolean | CompileTimingListener;
  /** Persistent or in-memory target/file cache store. */
  cache?: CompileCacheStore;
  /** Bypass all cache reads and writes, even when a store is supplied. */
  noCache?: boolean;
  /** Internal: receives every cache key touched by this operation. */
  cacheUsage?: Set<string>;
}

function relativeFile(file: string | null | undefined): string | null {
  if (!file) return file ?? null;
  return projectRelativePath(String(file));
}

function toDiagnostic(input: any): ProjectDiagnostic {
  return {
    ...input,
    severity: input.severity === 'error' ? 'error' : 'warning',
    code: String(input.code ?? input.ruleId ?? 'FX000'),
    message: String(input.message ?? ''),
    file: relativeFile(input.file),
  };
}

function toErrorDiagnostic(error: any, fallbackCode = 'FX000'): ProjectDiagnostic {
  return toDiagnostic({
    severity: 'error',
    code: error?.code ?? fallbackCode,
    message: error?.message ?? String(error),
    file: error?.file,
    line: error?.line,
    column: error?.column,
  });
}

function mergeSecurity(
  base: SecuritySettings | undefined,
  override: Partial<SecuritySettings> | undefined,
): SecuritySettings {
  const input: Record<string, any> = { ...(base ?? DEFAULT_SECURITY) };
  for (const key of ['network', 'filesystem', 'extensions'] as const) {
    if (override && override[key] !== undefined) input[key] = override[key];
  }
  return normalizeSecurity(input);
}

function loadProjectConfig(fs: ProjectFs, options: ProjectOperationOptions) {
  let loaded: any;
  if (options.useConfigFile === false) {
    loaded = {
      project: { ...DEFAULT_PROJECT },
      fx: { ...DEFAULT_FX, security: { ...DEFAULT_SECURITY } },
      vendor: [],
      features: [],
      vendorDir: 'extensions',
      raw: {},
      path: null,
    };
  } else {
    loaded = loadConfigFrom(fs, '/');
  }
  if (options.projectConfig) {
    loaded.project = normalizeProject({
      ...loaded.project,
      ...options.projectConfig,
    });
  }
  if (options.fxConfig) {
    const merged = { ...loaded.fx, ...options.fxConfig };
    if (options.fxConfig.security) merged.security = mergeSecurity(loaded.fx.security, options.fxConfig.security);
    loaded.fx = merged;
  }
  const security = mergeSecurity(loaded.fx?.security, options.security);
  const fx = { ...loaded.fx, security };
  return { ...loaded, fx, security };
}

function patternsOf(loaded: any, options: ProjectOperationOptions) {
  const testPattern =
    options.testPattern ?? (loaded.fx?.tests ? loaded.fx.tests.pattern : null) ?? DEFAULT_TEST_PATTERN;
  const runPattern = options.runPattern ?? (loaded.fx?.run ? loaded.fx.run.pattern : null) ?? DEFAULT_RUN_PATTERN;
  return { testPattern, runPattern };
}

function resolveSources(
  fs: ProjectFs,
  loaded: any,
  options: ProjectOperationOptions,
): Array<{ file: string; source: string }> {
  const { testPattern, runPattern } = patternsOf(loaded, options);
  return resolveSourceEntries(
    fs,
    loaded,
    {
      source: options.source,
      sources: options.sources,
      path: options.path,
      include: options.include,
      exclude: options.exclude,
      testPattern,
      runPattern,
    },
    options.parseCache,
  ).map((entry) => ({ file: entry.file, source: entry.source }));
}

function compilerFor(
  fs: ProjectFs,
  loaded: any,
  entries: Array<{ file: string; source: string }>,
  options: ProjectOperationOptions,
  extensionResult: any,
  extra: {
    seedBroadcasts?: Record<string, string>;
    recordTiming?: (stage: string, durationMs: number, target?: string) => void;
    catalogOverride?: Record<string, any>;
  } = {},
) {
  const configDir = loaded.path ? dirname(loaded.path) : '/';
  const baseDir = configDir;
  return new Compiler({
    project: loaded.project,
    catalog: extra.catalogOverride ?? { ...extensionResult.catalog, ...(options.catalog ?? {}) },
    extensionUrls: {
      ...extensionResult.extensionUrls,
      ...(options.extensionUrls ?? {}),
    },
    configuredExtensions: extensionResult.extensionIds,
    runMode: options.runMode,
    file: projectRelativePath(entries[0]?.file ?? '/input.tfx'),
    stableIds: options.stableIds !== false,
    seedBroadcasts: extra.seedBroadcasts,
    recordTiming: extra.recordTiming,
    loadAsset: (assetPath: string, loc?: any): Uint8Array => {
      const from = loc && loc.file ? dirname(String(loc.file)) : baseDir;
      const resolved = isAbsolutePath(assetPath) ? assetPath : resolvePath(from, assetPath);
      if (!fs.exists(resolved)) throw new Error(`Asset ${JSON.stringify(assetPath)} does not exist`);
      return fs.readBytes(resolved);
    },
  });
}

function compileEntries(
  fs: ProjectFs,
  loaded: any,
  entries: Array<{ file: string; source: string }>,
  parseCache?: ParseCache,
) {
  if (entries.length === 0) throw new Error('No Triflare Fx sources to compile');
  const asts = entries.map(({ file, source }) => {
    const cached = parseCache?.get(file);
    if (cached && cached.source === source) return { ast: cached.ast, file };
    try {
      const ast = parse(source, projectRelativePath(file));
      parseCache?.set(file, { source, ast });
      return { ast, file };
    } catch (error: any) {
      if (error && typeof error === 'object') {
        error.file = relativeFile(error.file ? String(error.file) : projectRelativePath(file));
      }
      throw error;
    }
  });
  const ast = mergePrograms(asts, {
    partialSprites: Boolean(loaded.fx?.partialSprites),
  });
  return { ast, asts };
}

function publicExtensionMetadata(extensionResult: any) {
  return (extensionResult.extensions ?? []).map((entry: any) => ({
    id: entry.id,
    name: entry.name,
    builtin: entry.builtin,
    remote: entry.remote,
    requiresUnsandboxed: entry.requiresUnsandboxed,
    trusted: entry.trusted,
    sandboxMode: entry.sandboxMode,
    sourceHash: entry.sourceHash,
    file: relativeFile(entry.file),
    url: entry.url,
    dataUri: entry.dataUri,
    blocks: entry.blocks,
    capabilities: entry.capabilities,
    warnings: [],
  }));
}

export interface CompileProjectResult {
  project: ProjectJson;
  assets: Map<string, Uint8Array>;
  sources: Array<{ path: string; text: string }>;
  files: string[];
  extensions: any[];
  extensionUrls: Record<string, string>;
  warnings: string[];
  diagnostics: ProjectDiagnostic[];
  config: any;
  fx: any;
  security: SecuritySettings;
  ast: Node;
  sourceMap: SourceMap;
  timings?: CompileTimings;
  cache?: CompileCacheStats;
}

function configFileFingerprint(fs: ProjectFs, loaded: any): { path: string | null; hash: string } {
  if (!loaded?.path || !fs.exists(loaded.path) || fs.isDirectory(loaded.path)) return { path: null, hash: '' };
  return { path: projectRelativePath(loaded.path), hash: sha256(fs.readBytes(loaded.path)) };
}

/** Hash every input that can change a vendored extension or lock check. */
function vendorInputFingerprint(fs: ProjectFs, loaded: any): string {
  const configDir = loaded?.path ? dirname(loaded.path) : '/';
  const records: Array<Record<string, unknown>> = [];
  const seenPaths = new Set<string>();
  const addFile = (path: string): void => {
    if (!fs.exists(path) || fs.isDirectory(path)) return;
    const normalized = normalizePath(resolvePath('/', path));
    if (seenPaths.has(normalized)) return;
    seenPaths.add(normalized);
    records.push({ path: projectRelativePath(normalized), hash: sha256(fs.readBytes(normalized)) });
  };
  addFile(joinPath(configDir, 'fx.lock'));
  records.push({ vendor: loaded?.vendor ?? [] });
  records.push({ features: loaded?.features ?? [] });
  records.push({ extensions: loaded?.project?.extensions ?? [] });
  for (const entry of loaded?.vendor ?? []) {
    if (entry?.local && entry.source) addFile(resolvePath(configDir, String(entry.source)));
  }
  for (const feature of loaded?.features ?? []) {
    if (feature?.file) addFile(resolvePath(configDir, String(feature.file)));
  }
  for (const extension of loaded?.project?.extensions ?? []) {
    const value = String(extension);
    if (/^data:/i.test(value) || /^https?:\/\//i.test(value)) {
      records.push({ inlineExtension: value });
    } else {
      addFile(resolvePath(configDir, value));
      addFile(resolvePath('/', value));
    }
  }
  const vendorDir = resolvePath(configDir, String(loaded?.vendorDir ?? loaded?.fx?.vendorDir ?? DEFAULT_VENDOR_DIR));
  if (fs.exists(vendorDir) && fs.isDirectory(vendorDir)) {
    for (const file of fs.listFiles(vendorDir)) addFile(file);
  }
  return stableHash(records);
}

function commonCacheInputs(
  loaded: any,
  options: ProjectOperationOptions,
  config: { path: string | null; hash: string },
  vendorInputHash: string,
) {
  return {
    format: COMPILE_CACHE_FORMAT,
    compilerAbi: COMPILER_ABI_VERSION,
    fxVersion: productVersion(),
    configPath: config.path,
    configHash: config.hash,
    vendorInputHash,
    project: loaded.project,
    fx: {
      partialSprites: Boolean(loaded.fx?.partialSprites),
      features: loaded.fx?.features ?? {},
      libraries: loaded.fx?.libraries ?? [],
      vendorDir: loaded.fx?.vendorDir ?? loaded.vendorDir ?? DEFAULT_VENDOR_DIR,
    },
    security: loaded.security,
    runMode: Boolean(options.runMode),
    stableIds: options.stableIds !== false,
    projectConfig: options.projectConfig ?? null,
    fxConfig: options.fxConfig ?? null,
    useConfigFile: options.useConfigFile !== false,
    extensionUrls: options.extensionUrls ?? {},
    catalog: options.catalog ?? null,
    trustedExtensions: options.trustedExtensions ?? [],
  };
}

function fileCacheKey(commonHash: string, file: string, source: string): string {
  return `file-${sha256(`${commonHash}\0${projectRelativePath(file)}\0${sha256(source)}`)}`;
}

/** Cached hashes of parsed AST nodes, reused while the node object is unchanged. */
const astPartHashes = new WeakMap<object, string>();

function astPartHash(value: unknown): string {
  if (value && typeof value === 'object') {
    const cached = astPartHashes.get(value);
    if (cached) return cached;
    const hash = sha256(JSON.stringify(value) ?? 'undefined');
    astPartHashes.set(value, hash);
    return hash;
  }
  return sha256(JSON.stringify(value) ?? 'undefined');
}

/** Hash one target body from its ordered top-level nodes and routed comments. */
function targetBodyHash(kind: 'stage' | 'sprite', name: string, nodes: unknown[], comments: unknown[]): string {
  const parts = [kind, name];
  for (const node of nodes) parts.push(astPartHash(node));
  parts.push('comments');
  for (const comment of comments) parts.push(astPartHash(comment));
  return sha256(parts.join('\0'));
}

interface TargetUnit {
  kind: 'stage' | 'sprite';
  name: string;
  label: string;
  spec: CompileTargetSpec;
  bodyHash: string;
  cacheKey: string;
}

function commentsForTarget(ast: Node, kind: 'stage' | 'sprite', name: string): any[] {
  const standalone = ast.standaloneComments ?? [];
  const spriteNames = new Set((ast.sprites ?? []).map((sprite: any) => String(sprite.name)));
  return standalone.filter((comment: any) => {
    const targetName = comment.target != null ? String(comment.target) : null;
    if (kind === 'stage') {
      return Boolean(comment.stage) || targetName == null || !spriteNames.has(targetName);
    }
    return !comment.stage && targetName === name;
  });
}

function targetUnits(ast: Node, commonHash: string, computeKeys: boolean): TargetUnit[] {
  const units: TargetUnit[] = [];
  const stageBodyHash = computeKeys
    ? targetBodyHash(
        'stage',
        'Stage',
        [...(ast.stage?.body ?? []), ...(ast.topItems ?? [])],
        commentsForTarget(ast, 'stage', 'Stage'),
      )
    : '';
  units.push({
    kind: 'stage',
    name: 'Stage',
    label: 'stage',
    spec: { kind: 'stage' },
    bodyHash: stageBodyHash,
    cacheKey: computeKeys ? `target-${sha256(`${commonHash}\0stage\0Stage\0${stageBodyHash}`)}` : '',
  });
  for (const sprite of ast.sprites ?? []) {
    const name = String(sprite.name);
    const bodyHash = computeKeys
      ? targetBodyHash('sprite', name, sprite.body ?? [], commentsForTarget(ast, 'sprite', name))
      : '';
    units.push({
      kind: 'sprite',
      name,
      label: `sprite:${name}`,
      spec: { kind: 'sprite', sprite },
      bodyHash,
      cacheKey: computeKeys ? `target-${sha256(`${commonHash}\0sprite\0${name}\0${bodyHash}`)}` : '',
    });
  }
  return units;
}

function extensionFingerprints(extensionResult: any): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of extensionResult?.extensions ?? []) {
    const id = String(entry.id);
    map[id] = stableHash({
      id,
      builtin: Boolean(entry.builtin),
      sourceHash: entry.sourceHash ?? null,
      sandboxMode: entry.sandboxMode ?? null,
      requiresUnsandboxed: Boolean(entry.requiresUnsandboxed),
      trusted: Boolean(entry.trusted),
      catalog: entry.catalog ?? {},
    });
  }
  return map;
}

function globalInterfaceMap(entries: GlobalInterfaceEntry[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of entries) map[`${entry.kind}:${entry.name}`] = stableHash(entry);
  return map;
}

function currentAssetHash(fs: ProjectFs, configDir: string, dep: AssetDependency): string | null {
  const from = dep.file ? dirname(dep.file) : configDir;
  const resolved = isAbsolutePath(dep.path) ? dep.path : resolvePath(from, dep.path);
  if (!fs.exists(resolved) || fs.isDirectory(resolved)) return null;
  try {
    return sha256(fs.readBytes(resolved));
  } catch {
    return null;
  }
}

function isCachedTargetFor(record: CachedTargetRecord, unit: TargetUnit): boolean {
  return record.target.kind === unit.kind && record.target.name === unit.name;
}

async function validateCachedTarget({
  record,
  unit,
  globals,
  extensions,
  access,
  fs,
  configDir,
}: {
  record: CachedTargetRecord;
  unit: TargetUnit;
  globals: Record<string, string>;
  extensions: Record<string, string>;
  access: CacheAccess;
  fs: ProjectFs;
  configDir: string;
}): Promise<{ ok: true; assets: Map<string, Uint8Array> } | { ok: false; reason: string }> {
  if (!isCachedTargetFor(record, unit)) return { ok: false, reason: 'target-identity' };
  for (const [key, fingerprint] of Object.entries(record.dependencies.globals)) {
    if (globals[key] !== fingerprint) return { ok: false, reason: `global:${key}` };
  }
  for (const [id, fingerprint] of Object.entries(record.dependencies.extensions)) {
    const current = extensions[id] ?? stableHash({ missingExtension: id });
    if (current !== fingerprint) return { ok: false, reason: `extension:${id}` };
  }
  for (const dep of record.dependencies.assets) {
    if (currentAssetHash(fs, configDir, dep) !== dep.hash) {
      return { ok: false, reason: `asset:${dep.path}` };
    }
  }
  const assets = new Map<string, Uint8Array>();
  const entries = Object.entries(record.assetKeys);
  const blobs = await Promise.all(entries.map(([, hash]) => access.read(`asset-${hash}`, isCachedAssetRecord)));
  for (let index = 0; index < entries.length; index++) {
    const [md5ext, hash] = entries[index] as [string, string];
    const assetRecord = blobs[index];
    if (!assetRecord || assetRecord.sha256 !== hash) {
      return { ok: false, reason: `asset-blob:${md5ext}` };
    }
    const bytes = decodeAssetBytes(assetRecord.base64);
    if (!bytes || sha256(bytes) !== hash) return { ok: false, reason: `asset-blob:${md5ext}` };
    assets.set(md5ext, bytes);
  }
  return { ok: true, assets };
}

function resultFromCachedTarget(record: CachedTargetRecord, assets: Map<string, Uint8Array>): CompiledTargetResult {
  return {
    kind: record.target.kind,
    name: record.target.name,
    target: record.targetJson,
    assets,
    sourceMap: record.sourceMap,
    globals: record.globals,
    broadcasts: record.broadcasts,
    monitors: record.monitors,
    warnings: record.warnings,
    requiredExtensions: record.requiredExtensions,
    extensionsUsed: record.extensionsUsed,
    globalDependencies: record.globalDependencies,
    assetDependencies: record.dependencies.assets,
  };
}

async function collectFileCache(
  fs: ProjectFs,
  options: ProjectOperationOptions,
  commonHash: string,
  parseCache: ParseCache,
  access: CacheAccess,
): Promise<Set<string>> {
  const hits = new Set<string>();
  if (!access.enabled) return hits;
  const candidates = new Map<string, string>();
  const add = (path: string, source: string): void => {
    candidates.set(normalizePath(path), source);
  };
  const extension = sourceExtension().toLowerCase();
  for (const file of fs.listFiles('/')) {
    if (fs.isDirectory(file)) continue;
    if (!file.toLowerCase().endsWith(extension)) continue;
    add(file, fs.readText(file));
  }
  if (typeof options.source === 'string') {
    const path = normalizeProjectPath(options.path ?? 'input.tfx');
    add(path, options.source);
  }
  if (Array.isArray(options.sources)) {
    for (const entry of options.sources) {
      if (typeof entry === 'string') {
        const path = normalizeProjectPath(entry);
        add(path, fs.readText(path));
      } else {
        const path = normalizeProjectPath(entry.path ?? entry.file ?? 'input.tfx');
        const source = entry.text ?? entry.source ?? fs.readText(path);
        add(path, String(source));
      }
    }
  }
  const pending = [...candidates.entries()].map(async ([path, source]) => {
    const key = fileCacheKey(commonHash, path, source);
    const record = await access.read(key, isCachedFileRecord);
    return { path, source, key, record };
  });
  for (const { path, source, key, record } of await Promise.all(pending)) {
    if (!record) continue;
    if (record.path !== projectRelativePath(path) || record.sourceHash !== sha256(source)) {
      await access.remove(key);
      continue;
    }
    parseCache.set(path, { source, ast: record.ast });
    hits.add(path);
  }
  return hits;
}

async function writeFileCacheRecords(
  entries: Array<{ file: string; source: string }>,
  parseCache: ParseCache,
  commonHash: string,
  access: CacheAccess,
  stats: CompileCacheStats,
  hits: Set<string>,
): Promise<void> {
  if (!access.enabled) return;
  const seen = new Set<string>();
  const writes: Array<Promise<void>> = [];
  for (const entry of entries) {
    const file = normalizePath(entry.file);
    if (seen.has(file)) continue;
    seen.add(file);
    if (hits.has(file)) {
      stats.fileHits += 1;
      continue;
    }
    stats.fileMisses += 1;
    const cached = parseCache.get(entry.file);
    const ast = cached && cached.source === entry.source ? cached.ast : null;
    if (!ast) continue;
    const key = fileCacheKey(commonHash, file, entry.source);
    writes.push(
      access.write(key, {
        version: 1,
        path: projectRelativePath(file),
        sourceHash: sha256(entry.source),
        ast,
      }),
    );
  }
  await Promise.all(writes);
}

async function storeTargetRecord({
  access,
  unit,
  result,
  globals,
  extensions,
  writtenAssets,
}: {
  access: CacheAccess;
  unit: TargetUnit;
  result: CompiledTargetResult;
  globals: Record<string, string>;
  extensions: Record<string, string>;
  writtenAssets: Set<string>;
}): Promise<void> {
  const assetKeys: Record<string, string> = {};
  for (const [md5ext, bytes] of result.assets) {
    const hash = sha256(bytes);
    assetKeys[md5ext] = hash;
    if (writtenAssets.has(hash)) continue;
    writtenAssets.add(hash);
    await access.write(`asset-${hash}`, {
      version: 1,
      sha256: hash,
      base64: encodeAssetBytes(bytes),
    });
  }
  const dependencyGlobals: Record<string, string> = {};
  for (const key of result.globalDependencies) dependencyGlobals[key] = globals[key] ?? '';
  const dependencyExtensions: Record<string, string> = {};
  for (const id of [...new Set([...result.extensionsUsed, ...result.requiredExtensions])].sort()) {
    dependencyExtensions[id] = extensions[id] ?? stableHash({ missingExtension: id });
  }
  const record: CachedTargetRecord = {
    version: 1,
    target: { kind: unit.kind, name: unit.name },
    targetJson: result.target,
    sourceMap: result.sourceMap,
    globals: result.globals,
    broadcasts: result.broadcasts,
    monitors: result.monitors,
    warnings: result.warnings,
    requiredExtensions: result.requiredExtensions,
    extensionsUsed: result.extensionsUsed,
    globalDependencies: result.globalDependencies,
    assetKeys,
    dependencies: {
      globals: dependencyGlobals,
      extensions: dependencyExtensions,
      assets: result.assetDependencies,
    },
  };
  await access.write(unit.cacheKey, record);
}

/** Compile a project file set to project JSON and asset bytes. */
export async function compileProject(
  files: FileSet,
  options: ProjectOperationOptions = {},
): Promise<CompileProjectResult> {
  const timings = createTimingCollector(options.timings);
  const timed = <T>(stage: string, run: () => T): T => {
    const start = nowMs();
    try {
      return run();
    } finally {
      timings?.add(stage, nowMs() - start);
    }
  };
  const timedAsync = async <T>(stage: string, run: () => Promise<T>): Promise<T> => {
    const start = nowMs();
    try {
      return await run();
    } finally {
      timings?.add(stage, nowMs() - start);
    }
  };
  const { fs: baseFs } = createProjectFileSet(files);
  const fs = mountLibraries(baseFs, options.libraries);
  const parseCache: ParseCache = options.noCache ? new Map() : (options.parseCache ?? new Map());
  const resolveOptions = { ...options, parseCache };
  const loaded = timed('config', () => loadProjectConfig(fs, options));
  const configDir = loaded.path ? dirname(loaded.path) : '/';
  const configFingerprint = timed('config', () => configFileFingerprint(fs, loaded));
  const vendorFingerprint = timed('config', () => vendorInputFingerprint(fs, loaded));
  const common = commonCacheInputs(loaded, options, configFingerprint, vendorFingerprint);
  const commonHash = timed('index', () => stableHash(common));

  const cacheEnabled = Boolean(options.cache) && !options.noCache && options.stableIds !== false;
  const cacheStats = createCompileCacheStats(cacheEnabled);
  const access = new CacheAccess(cacheEnabled ? (options.cache as CompileCacheStore) : null, cacheStats);
  const fileHits = await timedAsync('file-cache', () => collectFileCache(fs, options, commonHash, parseCache, access));
  const entries = timed('sources', () => resolveSources(fs, loaded, resolveOptions));
  await timedAsync('file-cache-write', () =>
    writeFileCacheRecords(entries, parseCache, commonHash, access, cacheStats, fileHits),
  );
  const fetchImpl = options.fetch ?? options.fetchImpl;
  const extensionResult = await timedAsync('extensions', () =>
    loadProjectCatalog({
      fs,
      configDir,
      loaded,
      security: loaded.security,
      trustedExtensions: options.trustedExtensions ?? [],
      fetchImpl,
    }),
  );
  const { ast } = timed('merge', () => compileEntries(fs, loaded, entries, parseCache));
  // Vendor bytes are a file-cache key input. Target records instead depend on
  // the extensions they use, so an extension edit does not rebuild unrelated targets.
  const targetCommonHash = cacheEnabled
    ? timed('index', () => stableHash({ ...common, vendorInputHash: undefined }))
    : '';
  const mergedCatalog = timed('index', () => ({ ...extensionResult.catalog, ...(options.catalog ?? {}) }));
  const units = timed('index', () => targetUnits(ast, targetCommonHash, cacheEnabled));
  const cachedTargets = cacheEnabled
    ? await timedAsync('cache-lookup', () =>
        Promise.all(units.map((unit) => access.read(unit.cacheKey, isCachedTargetRecord))),
      )
    : [];
  const extensionMap = extensionFingerprints(extensionResult);
  const broadcastSeed: Record<string, string> = {};
  const globalsByKey: Record<string, string> = {};
  const results: CompiledTargetResult[] = [];
  const writtenAssets = new Set<string>();
  let stageResult: CompiledTargetResult | null = null;
  const recordTiming = timings
    ? (stage: string, durationMs: number, target?: string) => timings.add(stage, durationMs, target)
    : undefined;

  for (let unitIndex = 0; unitIndex < units.length; unitIndex++) {
    const unit = units[unitIndex] as TargetUnit;
    let result: CompiledTargetResult | null = null;
    let missReason: string | null = null;
    if (cacheEnabled) {
      const record = cachedTargets[unitIndex];
      if (record) {
        const validated = await timedAsync('cache-validate', () =>
          validateCachedTarget({
            record,
            unit,
            globals: globalsByKey,
            extensions: extensionMap,
            access,
            fs,
            configDir,
          }),
        );
        if (validated.ok) {
          result = resultFromCachedTarget(record, validated.assets);
          cacheStats.targetHits += 1;
          cacheStats.reusedTargets.push(unit.label);
        } else {
          missReason = validated.reason;
          await access.remove(unit.cacheKey);
        }
      } else {
        missReason = 'missing';
      }
    }

    if (!result) {
      if (cacheEnabled) {
        cacheStats.targetMisses += 1;
        cacheStats.recompiledTargets.push(unit.label);
        cacheStats.recompileReasons[unit.label] = missReason ?? 'missing';
      }
      const compiler = compilerFor(fs, loaded, entries, options, extensionResult, {
        seedBroadcasts: broadcastSeed,
        recordTiming,
        catalogOverride: mergedCatalog,
      });
      if (unit.kind === 'stage') {
        result = compiler.compileTarget(ast, unit.spec);
      } else {
        if (!stageResult) throw new Error('Internal error: stage target did not compile before sprites');
        result = compiler.compileTarget(ast, unit.spec, stageResult.globals);
      }
      if (cacheEnabled) {
        const compiled = result;
        await timedAsync('cache-write', () =>
          storeTargetRecord({
            access,
            unit,
            result: compiled,
            globals: globalsByKey,
            extensions: extensionMap,
            writtenAssets,
          }),
        );
      }
    }

    for (const broadcast of result.broadcasts) {
      if (!Object.hasOwn(broadcastSeed, broadcast.name)) broadcastSeed[broadcast.name] = broadcast.id;
    }
    if (unit.kind === 'stage') {
      stageResult = result;
      Object.assign(globalsByKey, globalInterfaceMap(result.globals));
    }
    results.push(result);
  }
  await access.flush();

  const assembler = compilerFor(fs, loaded, entries, options, extensionResult, { catalogOverride: mergedCatalog });
  const assembled = timed('assemble', () => assembler.assembleCompiledProject(results));
  const warnings = results.flatMap((result) => result.warnings);

  const diagnostics: ProjectDiagnostic[] = [];
  for (const warning of warnings)
    diagnostics.push({
      severity: 'warning',
      code: 'FX000',
      message: String(warning),
    });
  for (const warning of extensionResult.warnings ?? [])
    diagnostics.push({
      severity: 'warning',
      code: 'FX708',
      message: String(warning),
    });

  if (options.cacheUsage) {
    for (const key of access.usedKeys) options.cacheUsage.add(key);
  }

  return {
    project: assembled.project,
    assets: assembled.assets,
    sources: entries.map((entry) => ({
      path: projectRelativePath(entry.file),
      text: entry.source,
    })),
    files: entries.map((entry) => projectRelativePath(entry.file)),
    extensions: publicExtensionMetadata(extensionResult),
    extensionUrls: { ...extensionResult.extensionUrls },
    warnings: [...warnings, ...(extensionResult.warnings ?? [])],
    diagnostics,
    config: loaded.project,
    fx: loaded.fx,
    security: loaded.security,
    ast,
    sourceMap: assembled.sourceMap,
    ...(timings ? { timings: timings.report() } : {}),
    ...(options.cache || options.noCache ? { cache: cacheStats } : {}),
  };
}

/** Compile a project and pack its archive. */
export async function buildProject(
  files: FileSet,
  options: ProjectOperationOptions = {},
): Promise<
  CompileProjectResult & {
    archive: Uint8Array;
    sb3: Uint8Array;
    manifest: BuildManifest;
  }
> {
  const cacheUsage = options.cacheUsage ?? new Set<string>();
  const result = await compileProject(files, { ...options, cacheUsage });
  const packStart = nowMs();
  const archive = await packProject(result.project, result.assets);
  const packMs = nowMs() - packStart;
  const manifestStart = nowMs();
  const manifest = await createBuildManifest(archive, {
    project: result.project,
    sources: result.sources,
    stableIds: options.stableIds !== false,
  });
  const manifestMs = nowMs() - manifestStart;

  if (result.timings) {
    const stages = {
      ...result.timings.stages,
      pack: Math.round(packMs * 1000) / 1000,
      manifest: Math.round(manifestMs * 1000) / 1000,
    };
    const totalMs = Math.round(Object.values(stages).reduce((sum, value) => sum + value, 0) * 1000) / 1000;
    result.timings = { ...result.timings, stages, totalMs };
  }

  const cache = options.cache && !options.noCache && options.stableIds !== false ? options.cache : null;
  if (cache?.prune) {
    try {
      await cache.prune(cacheUsage);
    } catch {
      if (result.cache) result.cache.cacheErrors += 1;
    }
  }
  return { ...result, archive, sb3: archive, manifest };
}

/** Check a project and return diagnostics. This function never throws for project errors. */
export async function checkProject(
  files: FileSet,
  options: ProjectOperationOptions = {},
): Promise<{
  ok: boolean;
  diagnostics: ProjectDiagnostic[];
  warnings: string[];
  config: any;
  fx: any;
  security: SecuritySettings;
  files: string[];
  sources: Array<{ path: string; text: string }>;
  extensions: any[];
  tests: string[];
  runs: string[];
}> {
  const diagnostics: ProjectDiagnostic[] = [];
  const warnings: string[] = [];
  const parseCache = options.parseCache ?? new Map();
  const resolveOptions = { ...options, parseCache };
  let fileSet;
  let fs: ProjectFs;
  try {
    fileSet = createProjectFileSet(files);
    fs = mountLibraries(fileSet.fs, options.libraries);
  } catch (error: any) {
    return {
      ok: false,
      diagnostics: [
        {
          severity: 'error',
          code: 'FX000',
          message: error?.message ?? String(error),
        },
      ],
      warnings,
      config: DEFAULT_PROJECT,
      fx: DEFAULT_FX,
      security: DEFAULT_SECURITY,
      files: [],
      sources: [],
      extensions: [],
      tests: [],
      runs: [],
    };
  }
  let loaded: any;
  try {
    loaded = loadProjectConfig(fs, options);
  } catch (error: any) {
    return {
      ok: false,
      diagnostics: [
        toDiagnostic({
          severity: 'error',
          code: error?.code ?? 'FX000',
          message: error?.message ?? String(error),
          file: error?.file ?? configFilename(),
          line: error?.line,
          column: error?.column,
        }),
      ],
      warnings,
      config: DEFAULT_PROJECT,
      fx: DEFAULT_FX,
      security: DEFAULT_SECURITY,
      files: fileSet.paths.map(projectRelativePath),
      sources: [],
      extensions: [],
      tests: [],
      runs: [],
    };
  }
  for (const diagnostic of loaded.diagnostics ?? []) {
    diagnostics.push({
      severity: diagnostic.severity ?? 'warning',
      code: diagnostic.code ?? diagnostic.ruleId ?? 'FX710',
      ruleId: diagnostic.ruleId ?? diagnostic.code ?? 'FX710',
      message: String(diagnostic.message ?? ''),
      file: diagnostic.file ?? configFilename(),
      line: diagnostic.line,
      column: diagnostic.column,
      ...(diagnostic.suggestion ? { suggestion: diagnostic.suggestion } : {}),
    });
  }
  const configDir = loaded.path ? dirname(loaded.path) : '/';
  let entries: Array<{ file: string; source: string }> = [];
  try {
    entries = resolveSources(fs, loaded, resolveOptions);
  } catch (error: any) {
    diagnostics.push(toErrorDiagnostic(error));
  }

  let extensionResult: any = null;
  try {
    extensionResult = await loadProjectCatalog({
      fs,
      configDir,
      loaded,
      security: loaded.security,
      trustedExtensions: options.trustedExtensions ?? [],
      fetchImpl: options.fetch ?? options.fetchImpl,
    });
    for (const warning of extensionResult.warnings ?? []) warnings.push(String(warning));
  } catch (error: any) {
    diagnostics.push(
      toDiagnostic({
        severity: 'error',
        code: error?.code ?? 'FX708',
        message: error?.message ?? String(error),
      }),
    );
  }

  if (entries.length > 0) {
    try {
      const lint = lintProject({
        fs,
        sources: entries,
        config: loaded,
        configPath: loaded.path,
        configDir,
        rootDir: '/',
        extensionCatalog: extensionResult?.catalog ?? {},
        declaredExtensions: extensionResult?.extensionIds ?? [],
        lintConfig: loaded.fx?.lint,
        strict: false,
      });
      for (const diagnostic of lint.diagnostics ?? []) diagnostics.push(toDiagnostic(diagnostic));
    } catch (error: any) {
      diagnostics.push(toErrorDiagnostic(error));
    }

    try {
      if (extensionResult) {
        const { ast } = compileEntries(fs, loaded, entries, parseCache);
        const compiler = compilerFor(fs, loaded, entries, options, extensionResult);
        compiler.compile(ast);
      }
    } catch (error: any) {
      if (!diagnostics.some((item) => item.message === (error?.message ?? String(error))))
        diagnostics.push(
          toDiagnostic({
            severity: 'error',
            code: error?.code ?? 'FX000',
            message: error?.message ?? String(error),
            file: error?.file,
            line: error?.line,
            column: error?.column,
          }),
        );
    }
  }

  const { testPattern, runPattern } = patternsOf(loaded, options);
  let tests: string[] = [];
  let runs: string[] = [];
  try {
    tests = discoverTests(fs, { dir: '/', pattern: testPattern }).map((entry) => projectRelativePath(entry.file));
    if (tests.length) {
      const parsed = parseTests(
        tests.map((path) => ({
          file: path,
          source: fs.readText(`/${path}`),
        })),
      );
      for (const diagnostic of parsed.diagnostics ?? [])
        diagnostics.push(toDiagnostic({ severity: 'error', code: 'FX900', ...diagnostic }));
    }
  } catch (error: any) {
    diagnostics.push(
      toDiagnostic({
        severity: 'error',
        code: 'FX900',
        message: error?.message ?? String(error),
        file: error?.file,
        line: error?.line,
        column: error?.column,
      }),
    );
  }
  try {
    runs = discoverRuns(fs, { dir: '/', pattern: runPattern }).map((entry) => projectRelativePath(entry.file));
    if (runs.length) {
      parseRuns(
        runs.map((path) => ({
          file: path,
          source: fs.readText(`/${path}`),
        })),
      );
    }
  } catch (error: any) {
    diagnostics.push(
      toDiagnostic({
        severity: 'error',
        code: 'FX900',
        message: error?.message ?? String(error),
        file: error?.file,
        line: error?.line,
        column: error?.column,
      }),
    );
  }

  // Deduplicate by severity/code/file/line/column/message.
  const seen = new Set<string>();
  const unique = diagnostics.filter((item) => {
    const key = [item.severity, item.code, item.file ?? '', item.line ?? '', item.column ?? '', item.message].join(
      '\u0000',
    );
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  unique.sort((a, b) => {
    const severity = (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1);
    if (severity !== 0) return severity;
    const left = `${a.file ?? ''}:${a.line ?? 0}:${a.column ?? 0}`;
    const right = `${b.file ?? ''}:${b.line ?? 0}:${b.column ?? 0}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });

  return {
    ok: !unique.some((item) => item.severity === 'error'),
    diagnostics: unique,
    warnings: [...warnings, ...(extensionResult?.warnings ?? [])].filter(
      (warning, index, list) => list.indexOf(warning) === index,
    ),
    config: loaded.project,
    fx: loaded.fx,
    security: loaded.security,
    files: fileSet.paths.map(projectRelativePath),
    sources: entries.map((entry) => ({
      path: projectRelativePath(entry.file),
      text: entry.source,
    })),
    extensions: extensionResult ? publicExtensionMetadata(extensionResult) : [],
    tests,
    runs,
  };
}

/** Parse and normalize `fx.yaml`/`fx.yml` text. */
export function parseConfigText(text: string) {
  const parsed = parseConfig(text);
  return {
    ...parsed,
    security: parsed.fx?.security ?? { ...DEFAULT_SECURITY },
  };
}

/** Lint one source string. Returns the sorted diagnostic list. */
export function lintSource(
  source: string | { text?: string; source?: string; path?: string; file?: string },
  options: {
    path?: string;
    file?: string;
    config?: any;
    lintConfig?: any;
    strict?: boolean;
    extensionCatalog?: Record<string, any>;
    declaredExtensions?: string[];
    rules?: Record<string, string>;
  } = {},
): any[] {
  const text = typeof source === 'string' ? source : String(source?.text ?? source?.source ?? '');
  const file = String(
    (typeof source === 'object' ? (source?.path ?? source?.file) : null) ?? options.path ?? options.file ?? 'input.tfx',
  );
  const lintConfig = options.lintConfig ?? options.config?.fx?.lint;
  const report = lintAnalyze({
    sources: [{ file, source: text }],
    config: options.config ?? null,
    extensionCatalog: options.extensionCatalog ?? {},
    declaredExtensions: options.declaredExtensions ?? [],
    lintConfig,
    strict: Boolean(options.strict),
    overrides: options.rules ?? {},
  });
  const diagnostics = report.diagnostics as any[];
  Object.defineProperty(diagnostics, 'diagnostics', {
    value: diagnostics,
    enumerable: false,
  });
  Object.defineProperty(diagnostics, 'summary', {
    value: report.summary,
    enumerable: false,
  });
  return diagnostics;
}

/** Apply safe lint fixes to source text. */
export function fixSource(
  source: string | { text: string; path?: string },
  options: { path?: string; config?: any } = {},
): string {
  const text = typeof source === 'string' ? source : source.text;
  const file = typeof source === 'string' ? (options.path ?? 'input.tfx') : (source.path ?? 'input.tfx');
  const diagnostics = lintSource({ text, path: file }, options);
  const fixed = applyFixes([{ file, source: text }], diagnostics);
  return fixed.sources.get(file) ?? text;
}

/** Decompile project JSON to Fx source. */
export function decompileProject(
  project: ProjectJson,
  options: { assetPrefix?: string; catalog?: Record<string, any> } = {},
): string {
  return decompileJson(project, options);
}

/** Unpack an archive and decompile its project JSON. */
export async function decompileProjectFiles(
  bytes: Uint8Array,
  options: {
    assetPrefix?: string;
    catalog?: Record<string, any>;
    fetch?: typeof fetch;
    fetchImpl?: typeof fetch;
    security?: Partial<SecuritySettings>;
  } = {},
): Promise<string> {
  const files = await unpackProject(bytes);
  const json = files.get('project.json');
  if (!json) throw new Error('Not a Scratch project: missing project.json');
  const project = parseExtendedJson(new TextDecoder().decode(json)) as ProjectJson;
  let catalog = options.catalog ? { ...options.catalog } : {};
  const fetchImpl = options.fetch ?? options.fetchImpl ?? (options.security?.network ? globalThis.fetch : undefined);
  if (!options.catalog && project.extensionURLs) {
    for (const [id, uri] of Object.entries(project.extensionURLs)) {
      let source: string | null = null;
      if (/^data:/i.test(uri)) {
        source = readExtensionDataUri(uri);
      } else if (/^https?:/i.test(uri) && fetchImpl) {
        try {
          const url = rewriteExtensionUrl(uri).url;
          const response = await fetchImpl(url);
          if (response?.ok) source = await response.text();
        } catch {
          // Decompilation still works for blocks the built-in catalog knows.
        }
      }
      if (source == null) continue;
      try {
        const inspected = await inspectExtension({ text: source }, { path: `${id}.js` });
        catalog = { ...catalog, ...inspected.catalog };
      } catch {
        // Decompilation still works for blocks the built-in catalog knows.
      }
    }
  }
  return decompileJson(project, {
    ...options,
    catalog: Object.keys(catalog).length ? catalog : options.catalog,
  });
}

export { packProject, unpackProject };

/** Internal helper: compile from a virtual fs when config is already loaded. */
export async function buildFromVirtualFs({
  fs,
  loaded,
  options = {},
  extensionResult,
  testPattern,
  runPattern,
  runMode,
}: {
  fs: ProjectFs;
  loaded: any;
  options?: ProjectOperationOptions;
  extensionResult?: any;
  testPattern?: string | null;
  runPattern?: string | null;
  runMode?: boolean;
}): Promise<{
  project: ProjectJson;
  assets: Map<string, Uint8Array>;
  sb3: Uint8Array;
  ast: Node;
  entries: Array<{ file: string; source: string }>;
  extensionResult: any;
  warnings: string[];
  sourceMap: SourceMap;
}> {
  const parseCache = options.parseCache ?? new Map();
  const mergedOptions = {
    ...options,
    ...(testPattern !== undefined ? { testPattern } : {}),
    ...(runPattern !== undefined ? { runPattern } : {}),
    ...(runMode !== undefined ? { runMode } : {}),
    parseCache,
  };
  const configDir = loaded.path ? dirname(loaded.path) : '/';
  const resolvedExtensions =
    extensionResult ??
    (await loadProjectCatalog({
      fs,
      configDir,
      loaded,
      security:
        mergedOptions.security && loaded.security
          ? mergeSecurity(loaded.security, mergedOptions.security)
          : (loaded.security ?? DEFAULT_SECURITY),
      trustedExtensions: mergedOptions.trustedExtensions ?? [],
      fetchImpl: mergedOptions.fetch ?? mergedOptions.fetchImpl,
    }));
  const entries = resolveSources(fs, loaded, mergedOptions);
  const { ast } = compileEntries(fs, loaded, entries, parseCache);
  const compiler = compilerFor(fs, loaded, entries, mergedOptions, resolvedExtensions);
  const { project, assets, sourceMap } = compiler.compile(ast);
  const sb3 = await packProject(project, assets);
  return {
    project,
    assets,
    sb3,
    ast,
    entries,
    extensionResult: resolvedExtensions,
    warnings: [...(compiler.warnings ?? []), ...(resolvedExtensions.warnings ?? [])],
    sourceMap,
  };
}

/** Internal helper: load config and resolve extensions before execution. */
export async function prepareExecution(
  files: FileSet,
  options: ProjectOperationOptions = {},
): Promise<{
  fs: ProjectFs;
  loaded: any;
  extensionState: any;
  paths: string[];
}> {
  const { fs: baseFs, paths } = createProjectFileSet(files);
  const fs = mountLibraries(baseFs, options.libraries);
  const loaded = loadProjectConfig(fs, options);
  const configDir = loaded.path ? dirname(loaded.path) : '/';
  const extensionState = await loadProjectCatalog({
    fs,
    configDir,
    loaded,
    security: loaded.security,
    trustedExtensions: options.trustedExtensions ?? [],
    fetchImpl: options.fetch ?? options.fetchImpl,
  });
  const extensions = (extensionState.extensions ?? []).map((entry: any) => ({
    id: entry.id,
    name: entry.name,
    label: entry.label,
    builtin: entry.builtin,
    remote: entry.remote,
    requiresUnsandboxed: entry.requiresUnsandboxed,
    trusted: entry.trusted,
    sandboxMode: entry.sandboxMode,
    sourceHash: entry.sourceHash,
    file: entry.file,
    url: entry.url,
    dataUri: entry.dataUri,
    blocks: entry.blocks,
    capabilities: entry.capabilities,
    warnings: [],
  }));
  return {
    fs,
    loaded,
    paths,
    extensionState: {
      catalog: extensionState.catalog,
      extensionUrls: extensionState.extensionUrls,
      extensionIds: extensionState.extensionIds,
      extensions,
      warnings: extensionState.warnings,
      diagnostics: extensionState.diagnostics,
      unsandboxed: extensionState.unsandboxed,
    },
  };
}
