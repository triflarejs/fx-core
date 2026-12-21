/**
 * Run-file discovery.
 *
 * Run files use the same glob rules as test files, so both share the matcher
 * and walker. They are never part of the project target.
 */
import { discoverTests } from '../test/discover.js';
import type { ProjectFs } from '../fs.js';
import { DEFAULT_RUN_PATTERN } from './pattern.js';

export { DEFAULT_RUN_PATTERN };

/** Find every run file under a directory, sorted by path. */
export function discoverRuns(
  fs: ProjectFs,
  options: { dir: string; pattern?: string; extension?: string } = {} as never,
): Array<{ file: string; relative: string }> {
  return discoverTests(fs, {
    dir: options.dir,
    pattern: options.pattern ?? DEFAULT_RUN_PATTERN,
    extension: options.extension,
  });
}
