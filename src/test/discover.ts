/**
 * Test-file discovery.
 *
 * Test files are ordinary `.tfx` sources that match a project glob. They are
 * never part of the project target, so both the test runner and the normal
 * build path use the same matcher.
 */
import type { ProjectFs } from '../fs.js';
import { normalizePath } from '../paths.js';
import { DEFAULT_TEST_PATTERN, matchesTestPattern } from './pattern.js';

export { DEFAULT_TEST_PATTERN, globToRegExp, matchesTestPattern } from './pattern.js';

const IGNORED_DIRS = new Set(['node_modules', 'build', 'dist', 'coverage', '.cache']);

/**
 * Find every test file under a directory.
 *
 * @returns matches sorted by path
 */
export function discoverTests(
  fs: ProjectFs,
  {
    dir,
    pattern = DEFAULT_TEST_PATTERN,
    extension = '.tfx',
  }: { dir: string; pattern?: string; extension?: string } = {} as never,
): Array<{ file: string; relative: string }> {
  if (!dir) throw new Error('discoverTests needs a directory');
  const root = normalizePath(dir);
  const found: string[] = [];
  const suffix = String(extension).toLowerCase();

  for (const file of fs.listFiles(root)) {
    const relative = file.slice(root.length).replace(/^\//, '');
    const segments = relative.split('/');
    const name = segments[segments.length - 1] as string;
    if (name.startsWith('.') || !name.toLowerCase().endsWith(suffix)) continue;
    if (segments.some((segment) => IGNORED_DIRS.has(segment))) continue;
    if (matchesTestPattern(relative, pattern)) found.push(file);
  }

  found.sort();
  return found.map((file) => ({
    file,
    relative: file.slice(root.length).replace(/^\//, ''),
  }));
}

/** Whether one explicit path is a test file for a project directory. */
export function isTestFile(file: string, dir: string, pattern = DEFAULT_TEST_PATTERN): boolean {
  const root = normalizePath(dir);
  const full = normalizePath(file);
  const relative = full.startsWith(`${root}/`) ? full.slice(root.length + 1) : full;
  return matchesTestPattern(relative, pattern);
}
