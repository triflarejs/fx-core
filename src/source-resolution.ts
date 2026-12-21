/**
 * Source resolution shared by compile, check, symbols and sessions.
 *
 * Resolves explicit sources or discovered project files, mounts external
 * library file sets, and expands `include "name";` statements and
 * `fx.libraries`. Included files keep their virtual path; libraries are
 * mounted under the hidden `/.fx-libs/<name>` tree so their relative asset
 * paths keep working. Hidden directories are never discovered as project
 * sources.
 */
import type { ProjectFs } from './fs.js';
import { createMemoryFs } from './fs.js';
import { createProjectFileSet, normalizeProjectPath, projectRelativePath, type FileSet } from './project-files.js';
import { dirname, isAbsolutePath, normalizePath, relativePath, resolvePath } from './paths.js';
import { parse } from './parser.js';
import { discoverSources } from './project.js';
import { DEFAULT_TEST_PATTERN } from './test/pattern.js';
import { DEFAULT_RUN_PATTERN } from './run/pattern.js';
import type { Node } from './types.js';

/** Reserved hidden directory that holds mounted library projects. */
export const LIBRARY_ROOT = '/.fx-libs';

export type LibraryFileSet = FileSet;

export type LibrariesOption = Record<string, LibraryFileSet> | Array<{ name: string; files: LibraryFileSet }>;

export interface ParseCacheEntry {
  source: string;
  ast: Node;
}

export type ParseCache = Map<string, ParseCacheEntry>;

export interface SourceInput {
  path?: string;
  file?: string;
  text?: string;
  source?: string;
}

export interface ResolveSourceOptions {
  source?: string;
  sources?: Array<string | SourceInput>;
  path?: string;
  include?: string[];
  exclude?: string[];
  libraries?: LibrariesOption;
  testPattern?: string | null;
  runPattern?: string | null;
  /** Include test files in discovery (for the symbol index). */
  includeTests?: boolean;
  /** Include run files in discovery (for the symbol index). */
  includeRuns?: boolean;
}

export interface ResolvedSource {
  /** Absolute virtual path, for example `/src/main.tfx`. */
  file: string;
  source: string;
  ast: Node;
}

function cleanLibraryName(name: unknown): string {
  const raw = String(name ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!raw || raw.split('/').some((part) => part === '..' || part === ''))
    throw new Error(`Invalid library name: ${JSON.stringify(name)}`);
  return raw;
}

/** Normalize the `libraries` option into an ordered name -> file set map. */
export function normalizeLibrariesOption(libraries: LibrariesOption | undefined | null): Map<string, FileSet> {
  const map = new Map<string, FileSet>();
  if (!libraries) return map;
  if (Array.isArray(libraries)) {
    for (const entry of libraries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        throw new TypeError('Each library must be { name, files }');
      map.set(cleanLibraryName(entry.name), entry.files as FileSet);
    }
    return map;
  }
  for (const [name, files] of Object.entries(libraries)) {
    map.set(cleanLibraryName(name), files);
  }
  return map;
}

/**
 * Return a filesystem that also exposes every library file set under
 * `/.fx-libs/<name>`. Without libraries the original filesystem is returned.
 */
export function mountLibraries(fs: ProjectFs, libraries: LibrariesOption | undefined | null): ProjectFs {
  const normalized = normalizeLibrariesOption(libraries);
  if (normalized.size === 0) return fs;
  const out = createMemoryFs({}, '/');
  for (const file of fs.listFiles('/')) {
    if (fs.isDirectory(file)) continue;
    out.writeBytes(file, fs.readBytes(file));
  }
  for (const [name, files] of normalized) {
    const set = createProjectFileSet(files);
    for (const path of set.paths) {
      out.writeBytes(`${LIBRARY_ROOT}/${name}${path.startsWith('/') ? path : `/${path}`}`, set.fs.readBytes(path));
    }
  }
  return out;
}

function sourceError(
  message: string,
  loc: any,
  code = 'FX712',
): Error & {
  code?: string;
  file?: string | null;
  line?: number | null;
  column?: number | null;
} {
  const error: any = new Error(message);
  error.code = code;
  error.file = loc?.file ? projectRelativePath(String(loc.file)) : null;
  error.line = loc?.line ?? null;
  error.column = loc?.column ?? null;
  return error;
}

function parseSource(file: string, source: string, parseCache: ParseCache | undefined): Node {
  const cached = parseCache?.get(file);
  if (cached && cached.source === source) return cached.ast;
  let ast: Node;
  try {
    ast = parse(source, projectRelativePath(file));
  } catch (error: any) {
    if (error && typeof error === 'object') {
      error.file = projectRelativePath(String(error.file ?? file));
    }
    throw error;
  }
  parseCache?.set(file, { source, ast });
  return ast;
}

interface IncludeContext {
  fs: ProjectFs;
  testPattern: string | null;
  runPattern: string | null;
  parseCache?: ParseCache;
  /** fx.libraries names mapped to their resolved filesystem target. */
  libraries?: Map<string, string>;
}

/** Resolve one include target to a list of source files. */
function filesForInclude(context: IncludeContext, spec: string, fromFile: string | null, loc: any): string[] {
  const { fs, testPattern, runPattern } = context;
  const raw = String(spec ?? '')
    .replace(/\\/g, '/')
    .trim();
  if (raw === '') throw sourceError('include needs a library name or path', loc);
  const candidates: string[] = [];
  if (fromFile) {
    const relative = resolvePath(dirname(fromFile), raw);
    candidates.push(relative);
  } else if (isAbsolutePath(raw)) {
    candidates.push(normalizePath(raw));
  } else {
    candidates.push(resolvePath('/', raw));
  }
  candidates.push(resolvePath(LIBRARY_ROOT, raw));
  if (context.libraries) {
    for (const [name, libraryPath] of context.libraries) {
      if (raw === name) {
        candidates.push(libraryPath);
      } else if (raw.startsWith(`${name}/`)) {
        const rest = raw.slice(name.length + 1);
        candidates.push(fs.isDirectory(libraryPath) ? resolvePath(libraryPath, rest) : libraryPath);
      }
    }
  }
  const target = candidates.find((candidate) => fs.exists(candidate));
  if (!target) {
    const where = loc?.file ? ` in ${projectRelativePath(String(loc.file))}:${loc.line ?? 1}` : '';
    throw sourceError(
      `Library or file ${JSON.stringify(raw)} was not found${where}. Add it as a local source, pass it in options.libraries, or set fx.libraries.`,
      loc,
    );
  }
  if (fs.isDirectory(target)) {
    return discoverSources(fs, target, { testPattern, runPattern });
  }
  return [normalizePath(target)];
}

function expandEntry(
  context: IncludeContext,
  file: string,
  source: string,
  result: ResolvedSource[],
  visited: Set<string>,
  active: Set<string>,
): void {
  const absolute = normalizePath(file);
  if (active.has(absolute)) {
    const chain = [...active, absolute].map((entry) => projectRelativePath(entry));
    throw sourceError(`Include cycle: ${chain.join(' -> ')}`, {
      file: absolute,
      line: 1,
      column: 1,
    });
  }
  if (visited.has(absolute)) return;
  const ast = parseSource(absolute, source, context.parseCache);
  visited.add(absolute);
  active.add(absolute);
  result.push({ file: absolute, source, ast });
  try {
    for (const include of ast.includes ?? []) {
      const files = filesForInclude(context, String(include.path ?? ''), absolute, include.loc);
      for (const included of files) {
        if (active.has(normalizePath(included)))
          throw sourceError(
            `Include cycle: ${[...active, normalizePath(included)]
              .map((entry) => projectRelativePath(entry))
              .join(' -> ')}`,
            include.loc,
          );
        if (visited.has(normalizePath(included))) continue;
        expandEntry(context, included, context.fs.readText(included), result, visited, active);
      }
    }
  } finally {
    active.delete(absolute);
  }
}

function patternsOf(loaded: any, options: ResolveSourceOptions) {
  const testPattern =
    options.testPattern !== undefined
      ? options.testPattern
      : loaded?.fx?.tests
        ? loaded.fx.tests.pattern
        : DEFAULT_TEST_PATTERN;
  const runPattern =
    options.runPattern !== undefined
      ? options.runPattern
      : loaded?.fx?.run
        ? loaded.fx.run.pattern
        : DEFAULT_RUN_PATTERN;
  return { testPattern, runPattern };
}

/**
 * Resolve project sources, their includes and configured libraries into a
 * deterministic list of parsed entries.
 */
export function resolveSourceEntries(
  fs: ProjectFs,
  loaded: any,
  options: ResolveSourceOptions = {},
  parseCache?: ParseCache,
): ResolvedSource[] {
  const { testPattern, runPattern } = patternsOf(loaded, options);
  const configLibraries = new Map<string, string>();
  const configDir = loaded?.path ? dirname(loaded.path) : '/';
  for (const library of loaded?.fx?.libraries ?? []) {
    const name = String(library?.name ?? '');
    const spec = String(library?.path ?? library?.name ?? '');
    for (const candidate of [
      resolvePath(configDir, spec),
      resolvePath('/', spec),
      resolvePath(LIBRARY_ROOT, spec),
      resolvePath(LIBRARY_ROOT, name),
    ]) {
      if (fs.exists(candidate)) {
        configLibraries.set(name, candidate);
        break;
      }
    }
  }
  const context: IncludeContext = {
    fs,
    testPattern,
    runPattern,
    parseCache,
    libraries: configLibraries,
  };
  const base: Array<{ file: string; source: string }> = [];

  if (typeof options.source === 'string') {
    base.push({
      file: normalizeProjectPath(options.path ?? 'input.tfx'),
      source: options.source,
    });
  } else if (Array.isArray(options.sources)) {
    for (const entry of options.sources) {
      if (typeof entry === 'string') {
        const file = normalizeProjectPath(entry);
        base.push({ file, source: fs.readText(file) });
      } else {
        const file = normalizeProjectPath(entry.path ?? entry.file ?? 'input.tfx');
        const source = entry.text ?? entry.source ?? fs.readText(file);
        base.push({ file, source: String(source) });
      }
    }
  } else {
    let files = discoverSources(fs, '/', {
      testPattern: options.includeTests ? null : testPattern,
      runPattern: options.includeRuns ? null : runPattern,
    });
    if (options.include?.length) {
      const allowed = new Set(options.include.map((path) => normalizeProjectPath(path)));
      files = files.filter((file) => allowed.has(file));
    }
    if (options.exclude?.length) {
      const blocked = new Set(options.exclude.map((path) => normalizeProjectPath(path)));
      files = files.filter((file) => !blocked.has(file));
    }
    for (const file of files) base.push({ file, source: fs.readText(file) });
  }

  const result: ResolvedSource[] = [];
  const visited = new Set<string>();
  const active = new Set<string>();

  // Configured libraries load first, so their declarations establish a stable
  // base when a project file also has an `include` for the same library.
  for (const library of loaded?.fx?.libraries ?? []) {
    const name = String(library?.name ?? '');
    const spec = String(library?.path ?? library?.name ?? '');
    const candidates = [resolvePath(configDir, spec), resolvePath('/', spec)];
    const mounted = [resolvePath(LIBRARY_ROOT, spec), resolvePath(LIBRARY_ROOT, name)];
    let files: string[] | null = null;
    for (const candidate of candidates) {
      if (fs.exists(candidate)) {
        files = fs.isDirectory(candidate) ? discoverSources(fs, candidate, { testPattern, runPattern }) : [candidate];
        break;
      }
    }
    if (!files) {
      for (const candidate of mounted) {
        if (fs.exists(candidate)) {
          files = fs.isDirectory(candidate) ? discoverSources(fs, candidate, { testPattern, runPattern }) : [candidate];
          break;
        }
      }
    }
    if (!files) {
      throw sourceError(
        `Library ${JSON.stringify(name || spec)} from fx.libraries was not found. Pass its files in options.libraries or check the path.`,
        { file: loaded?.path, line: 1, column: 1 },
      );
    }
    for (const file of files) {
      if (visited.has(normalizePath(file))) continue;
      expandEntry(context, file, fs.readText(file), result, visited, active);
    }
  }

  for (const entry of base) {
    if (visited.has(normalizePath(entry.file))) continue;
    expandEntry(context, entry.file, entry.source, result, visited, active);
  }

  return result;
}

/** Path relative to the project root, for diagnostics and manifests. */
export function sourceDisplayPath(file: string): string {
  return relativePath('/', file);
}
