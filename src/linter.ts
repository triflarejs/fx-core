/**
 * Triflare Fx linter (Node entry point).
 *
 * The rules that only need source text live in `lint/analyze.js` so browser
 * tooling can reuse them. This module adds the checks that need the
 * filesystem: asset files, `assets/` usage and vendored extension hashes.
 * Both sets of diagnostics share severity handling, suppressions and ordering.
 */

import { parse } from './parser.js';
import type { ProjectFs } from './fs.js';
import { dirname, extname, joinPath, relativePath, resolvePath } from './paths.js';
import { LOCK_FILENAME, readLock } from './extension-lock.js';
import { sha256 } from './sha256.js';
import { DEFAULT_VENDOR_DIR } from './config.js';
import { META_RULES, applyFixes, lintSources as lintAnalyze, sortDiagnostics } from './lint/analyze.js';

export { META_RULES, applyFixes, sortDiagnostics };

/** Costume and sound formats PenguinMod can load. */
const COSTUME_FORMATS = new Set(['svg', 'png', 'jpg']);
const SOUND_FORMATS = new Set(['wav', 'mp3']);

/** Walk every body list in a parsed program (stage, sprites, top items). */
function eachBody(ast: any, visit: (body: any[]) => void): void {
  if (!ast) return;
  visit(ast.topItems ?? []);
  if (ast.stage) visit(ast.stage.body ?? []);
  for (const sprite of ast.sprites ?? []) visit(sprite.body ?? []);
}

/** Raw diagnostics for a project rule problem. */
function problem(ruleId: string, file: string | null, message: string, length = 1) {
  return { ruleId, file, line: 1, column: 1, message, length };
}

/** FX701/FX702/FX703: asset references on disk. */
function assetDiagnostics({
  fs,
  sources = [],
  configPath = null,
  rootDir = null,
}: {
  fs: ProjectFs;
  sources?: Array<{ file: string; source: string }>;
  configPath?: string | null;
  rootDir?: string | null;
}) {
  const diagnostics: any[] = [];
  const referenced = new Set();

  for (const { file, source } of sources) {
    let ast;
    try {
      ast = parse(source, file);
    } catch {
      continue; // FX000 already covers the parse error.
    }
    eachBody(ast, (body: any[]) => {
      for (const item of body) {
        if (item.type !== 'PropertyDecl') continue;
        if (item.key !== 'costumes' && item.key !== 'sounds') continue;
        const formats = item.key === 'costumes' ? COSTUME_FORMATS : SOUND_FORMATS;
        for (const entry of item.value) {
          const holder = entry.loc?.file ?? file;
          const absolute = resolvePath(dirname(holder), entry.value);
          referenced.add(absolute);
          if (!fs.exists(absolute)) {
            diagnostics.push({
              ruleId: 'FX701',
              file: entry.loc?.file ?? file,
              line: entry.loc?.line ?? 1,
              column: entry.loc?.column ?? 1,
              length: String(entry.value).length,
              message: `Asset ${JSON.stringify(entry.value)} does not exist.`,
            });
          }
          const extension = extname(entry.value).slice(1).toLowerCase();
          if (extension && !formats.has(extension)) {
            diagnostics.push({
              ruleId: 'FX702',
              file: entry.loc?.file ?? file,
              line: entry.loc?.line ?? 1,
              column: entry.loc?.column ?? 1,
              length: String(entry.value).length,
              message: `Asset ${JSON.stringify(entry.value)} uses .${extension}; use ${[...formats].map((format) => format.toUpperCase()).join(', ')}.`,
            });
          }
        }
      }
    });
  }

  // The walk and the referenced set both use absolute paths, so resolve the
  // project directory even when the caller passed it relative to the cwd.
  const assetsDir = rootDir ? joinPath(rootDir, 'assets') : null;
  if (assetsDir && fs.exists(assetsDir) && fs.isDirectory(assetsDir)) {
    const walk = (dir: string) => {
      for (const entry of fs.list(dir)) {
        const name = entry.slice(entry.lastIndexOf('/') + 1);
        if (name.startsWith('.')) continue;
        const full = entry;
        if (fs.isDirectory(full)) walk(full);
        else if (!referenced.has(full)) {
          diagnostics.push({
            ruleId: 'FX703',
            file: full,
            line: 1,
            column: 1,
            message: `Asset ${JSON.stringify(relativePath(assetsDir, full))} is never used by a costume or sound.`,
          });
        }
      }
    };
    walk(assetsDir);
  }

  // `configPath` is unused for assets but keeps the call site symmetric.
  void configPath;
  return diagnostics;
}

/** FX706/FX707/FX708: extension sources and `fx.lock` verification. */
function extensionDiagnostics({
  fs,
  config = null,
  configPath = null,
  configDir = null,
}: {
  fs: ProjectFs;
  config?: any;
  configPath?: string | null;
  configDir?: string | null;
}) {
  const vendor = config?.vendor ?? [];
  const legacy = config?.project?.extensions ?? [];
  if (vendor.length === 0 && legacy.length === 0) return [];

  const diagnostics: any[] = [];
  const file = configPath ?? null;
  let lock: ReturnType<typeof readLock>;
  try {
    lock = readLock(fs, configDir ?? '/');
  } catch (error) {
    diagnostics.push(problem('FX708', file, (error as Error).message));
    return diagnostics;
  }

  for (const entry of vendor) {
    if (entry.remote && !lock.extensions[entry.name]?.sha256 && !entry.volatile) {
      diagnostics.push(
        problem(
          'FX706',
          file,
          `Extension ${JSON.stringify(entry.name)} loads mutable source ${JSON.stringify(entry.source)}; pin it in ${LOCK_FILENAME}.`,
        ),
      );
    }
  }
  for (const source of legacy) {
    if (/^https?:\/\//i.test(String(source))) {
      diagnostics.push(
        problem(
          'FX706',
          file,
          `project.extensions loads mutable source ${JSON.stringify(String(source))}; vendor it under \`vendor:\` and record it in ${LOCK_FILENAME}.`,
        ),
      );
    }
  }

  if (!configDir || !config) return diagnostics;
  const vendorDir = String(config.fx?.vendorDir || DEFAULT_VENDOR_DIR);
  for (const entry of vendor) {
    const locked = lock.extensions[entry.name];
    const target = locked?.file
      ? resolvePath(configDir, String(locked.file))
      : resolvePath(configDir, `${vendorDir}/${String(entry.name).replace(/\.js$/i, '')}.js`);
    if (!fs.exists(target)) {
      // A remote entry may still be fetched when network is enabled. Local
      // entries must exist in the file set.
      if (!entry.remote)
        diagnostics.push(
          problem('FX708', file, `Extension ${JSON.stringify(entry.name)} is missing from the project file set.`),
        );
      continue;
    }
    if (!locked?.sha256) {
      diagnostics.push(
        problem('FX708', file, `Extension ${JSON.stringify(entry.name)} has no entry in ${LOCK_FILENAME}.`),
      );
      continue;
    }
    const actual = sha256(fs.readBytes(target));
    if (actual !== locked.sha256) {
      diagnostics.push(
        problem('FX707', file, `Extension ${JSON.stringify(entry.name)} does not match \`${LOCK_FILENAME}\`.`),
      );
    }
  }
  return diagnostics;
}

/**
 * Lint sources plus the surrounding project.
 *
 * @param {{
 *   sources: Array<{file: string, source: string}>,
 *   config?: object|null,
 *   configPath?: string|null,
 *   configDir?: string|null,
 *   rootDir?: string|null,
 *   extensionCatalog?: Record<string, object>,
 *   declaredExtensions?: string[],
 *   lintConfig?: object,
 *   strict?: boolean,
 *   overrides?: Record<string, string>,
 * }} options
 */
export function lintSources(options: {
  fs: ProjectFs;
  sources?: Array<{ file: string; source: string }>;
  config?: any;
  configPath?: string | null;
  configDir?: string | null;
  rootDir?: string | null;
  extensionCatalog?: Record<string, any>;
  declaredExtensions?: string[];
  lintConfig?: any;
  strict?: boolean;
  overrides?: Record<string, string>;
}) {
  const extraDiagnostics = [...assetDiagnostics(options), ...extensionDiagnostics(options)];
  return lintAnalyze({ ...options, extraDiagnostics });
}
