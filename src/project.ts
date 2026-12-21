/**
 * Multi-file project assembly.
 *
 * A Triflare Fx project can be spread across any number of `.tfx` files in a
 * directory tree. This module discovers those files and merges their ASTs into
 * a single `Program`, so the rest of the pipeline keeps working with one AST.
 *
 * Discovery runs against a {@link ProjectFs}, so the same code serves Node, an
 * in-memory editor workspace and a browser directory handle.
 */
import { configFilename, sourceExtension } from './brand.js';
import { mergePrograms as mergeParsed } from './merge.js';
import type { ProjectFs } from './fs.js';
import { DEFAULT_TEST_PATTERN, matchesTestPattern } from './test/pattern.js';
import { DEFAULT_RUN_PATTERN } from './run/pattern.js';
import { normalizePath } from './paths.js';
import type { Node } from './types.js';

/** Directories never scanned for `.tfx` sources. */
const IGNORED_DIRS = new Set(['node_modules', 'build', 'dist', 'coverage', '.cache']);

function isIgnored(root: string, file: string): boolean {
  const relative = normalizePath(file).startsWith(normalizePath(root))
    ? normalizePath(file).slice(normalizePath(root).length).replace(/^\//, '')
    : normalizePath(file);
  return relative.split('/').some((part) => part.startsWith('.') || IGNORED_DIRS.has(part));
}

/**
 * Recursively find every `.tfx` file under `dir`, skipping hidden entries and
 * well-known build/dependency directories. Test and run files are skipped so
 * they never become part of the project target.
 *
 * Results are deterministic (sorted by path) so builds are reproducible.
 *
 * @param fs project filesystem
 * @param dir project directory
 * @param options `null` keeps test or run files
 * @returns absolute file paths
 */
export function discoverSources(
  fs: ProjectFs,
  dir: string,
  {
    testPattern = DEFAULT_TEST_PATTERN as string | null,
    runPattern = DEFAULT_RUN_PATTERN as string | null,
  }: {
    testPattern?: string | null;
    runPattern?: string | null;
  } = {},
): string[] {
  const root = normalizePath(dir);
  const extension = sourceExtension().toLowerCase();
  const found: string[] = [];

  for (const file of fs.listFiles(root)) {
    const name = file.slice(file.lastIndexOf('/') + 1);
    if (name.startsWith('.') || !name.toLowerCase().endsWith(extension)) continue;
    if (isIgnored(root, file)) continue;
    const relative = file.slice(root.length).replace(/^\//, '');
    if (testPattern && matchesTestPattern(relative, testPattern)) continue;
    if (runPattern && matchesTestPattern(relative, runPattern)) continue;
    found.push(file);
  }

  return found.sort();
}

/**
 * Merge parsed programs into a single project AST.
 *
 * The merge itself is pure; this wrapper only injects the configured config
 * filename so project-facing errors keep the right name.
 */
export function mergePrograms(
  entries: Array<{ ast: Node; file: string }>,
  options: { partialSprites?: boolean } = {},
): Node {
  return mergeParsed(entries, {
    ...options,
    configName: configFilename(),
  });
}
