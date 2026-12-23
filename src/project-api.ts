/**
 * Public project, lint, config and archive helpers.
 *
 * Every function takes a virtual file set and returns data. No function reads
 * the host filesystem, prints output, or depends on a terminal.
 */
import { configFilename } from './brand.js';
import { Compiler } from './compiler.js';
import { decompileProject as decompileJson } from './decompiler.js';
import {
  DEFAULT_FX,
  DEFAULT_PROJECT,
  DEFAULT_SECURITY,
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
import { dirname, isAbsolutePath, resolvePath } from './paths.js';
import { parse } from './parser.js';
import { mergePrograms } from './project.js';
import { mountLibraries, resolveSourceEntries, type LibrariesOption, type ParseCache } from './source-resolution.js';
import { loadProjectCatalog } from './project-catalog.js';
import { createProjectFileSet, projectRelativePath, type FileSet } from './project-files.js';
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
) {
  const configDir = loaded.path ? dirname(loaded.path) : '/';
  const baseDir = configDir;
  return new Compiler({
    project: loaded.project,
    catalog: { ...extensionResult.catalog, ...(options.catalog ?? {}) },
    extensionUrls: {
      ...extensionResult.extensionUrls,
      ...(options.extensionUrls ?? {}),
    },
    configuredExtensions: extensionResult.extensionIds,
    runMode: options.runMode,
    file: projectRelativePath(entries[0]?.file ?? '/input.tfx'),
    stableIds: options.stableIds !== false,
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
}

/** Compile a project file set to project JSON and asset bytes. */
export async function compileProject(
  files: FileSet,
  options: ProjectOperationOptions = {},
): Promise<CompileProjectResult> {
  const { fs: baseFs } = createProjectFileSet(files);
  const fs = mountLibraries(baseFs, options.libraries);
  const parseCache = options.parseCache ?? new Map();
  const resolveOptions = { ...options, parseCache };
  const loaded = loadProjectConfig(fs, options);
  const configDir = loaded.path ? dirname(loaded.path) : '/';
  const entries = resolveSources(fs, loaded, resolveOptions);
  const fetchImpl = options.fetch ?? options.fetchImpl;
  const extensionResult = await loadProjectCatalog({
    fs,
    configDir,
    loaded,
    security: loaded.security,
    trustedExtensions: options.trustedExtensions ?? [],
    fetchImpl,
  });
  const { ast } = compileEntries(fs, loaded, entries, parseCache);
  const compiler = compilerFor(fs, loaded, entries, options, extensionResult);
  const { project, assets, sourceMap } = compiler.compile(ast);

  const diagnostics: ProjectDiagnostic[] = [];
  for (const warning of compiler.warnings ?? [])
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

  return {
    project,
    assets,
    sources: entries.map((entry) => ({
      path: projectRelativePath(entry.file),
      text: entry.source,
    })),
    files: entries.map((entry) => projectRelativePath(entry.file)),
    extensions: publicExtensionMetadata(extensionResult),
    extensionUrls: { ...extensionResult.extensionUrls },
    warnings: [...(compiler.warnings ?? []), ...(extensionResult.warnings ?? [])],
    diagnostics,
    config: loaded.project,
    fx: loaded.fx,
    security: loaded.security,
    ast,
    sourceMap,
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
  const result = await compileProject(files, options);
  const archive = await packProject(result.project, result.assets);
  const manifest = await createBuildManifest(archive, {
    project: result.project,
    sources: result.sources,
    stableIds: options.stableIds !== false,
  });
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
