/**
 * Browser-safe `fx.yaml`/`fx.yml` reader for editor tooling.
 *
 * The full config loader (`src/config.js`) needs `node:fs` to search for the
 * file, so editors that only have the file's text use this instead. It reads
 * the settings lint diagnostics depend on — `fx.features` (with the older
 * `fx.<name>` keys as fallbacks), `fx.lint`, and the declared extension names —
 * and ignores everything else.
 */

import * as yaml from 'js-yaml';
import { configFilename } from '../brand.js';
import { normalizeLintConfig } from './config.js';
import { DEFAULT_TEST_PATTERN } from '../test/pattern.js';
import { DEFAULT_RUN_PATTERN } from '../run/pattern.js';

/** Extension name from a vendor path such as `extensions/signals.js`. */
function extensionName(source: string): string {
  const base = String(source).split(/[\\/]/).pop() ?? '';
  return base.replace(/\.js$/i, '');
}

/**
 * @param {string} text raw `fx.yaml`/`fx.yml` contents
 * @returns {{
 *   config: {fx: {partialSprites: boolean}},
 *   lintConfig: object,
 *   declaredExtensions: string[],
 *   testPattern: string|null,
 *   runPattern: string|null,
 *   projectName: string|null,
 *   error?: string,
 * }}
 */
export function parseProjectConfigText(text: string) {
  let raw: any;
  try {
    raw = (yaml.load(text) ?? {}) as any;
  } catch (error) {
    return {
      config: null,
      lintConfig: null,
      declaredExtensions: [],
      testPattern: null,
      runPattern: null,
      projectName: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      config: null,
      lintConfig: null,
      declaredExtensions: [],
      testPattern: null,
      runPattern: null,
      projectName: null,
      error: `${configFilename()} must contain a mapping at the top level`,
    };
  }

  const fx = raw.fx && typeof raw.fx === 'object' && !Array.isArray(raw.fx) ? raw.fx : {};
  const project = raw.project && typeof raw.project === 'object' && !Array.isArray(raw.project) ? raw.project : {};

  let lintConfig;
  try {
    lintConfig = normalizeLintConfig(fx.lint ?? {});
  } catch (error) {
    return {
      config: null,
      lintConfig: null,
      declaredExtensions: [],
      testPattern: null,
      runPattern: null,
      projectName: typeof project.name === 'string' ? project.name : null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const declaredExtensions = new Set();
  if (raw.vendor && typeof raw.vendor === 'object' && !Array.isArray(raw.vendor)) {
    for (const name of Object.keys(raw.vendor)) declaredExtensions.add(name);
  }
  if (Array.isArray(project.extensions)) {
    for (const source of project.extensions) {
      const name = extensionName(source);
      if (name) declaredExtensions.add(name);
    }
  }

  // `fx.features` is the canonical switch; older `fx.<name>` settings still
  // apply when the new key does not name that feature.
  const features = fx.features && typeof fx.features === 'object' && !Array.isArray(fx.features) ? fx.features : {};
  const setting = (name: string) => (Object.hasOwn(features, name) ? features[name] : fx[name]);

  const patternOf = (value: any, fallback: string | null) => {
    if (value === true) return fallback;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (value.enabled === false) return null;
      if (value.pattern === undefined) return fallback;
      if (typeof value.pattern === 'string' && value.pattern.trim()) return value.pattern.trim();
    }
    return null;
  };
  const testPattern = patternOf(setting('tests'), DEFAULT_TEST_PATTERN);
  const runPattern = patternOf(setting('run'), DEFAULT_RUN_PATTERN);
  const partial = setting('partialSprites');

  return {
    config: {
      fx: {
        partialSprites: partial != null && typeof partial === 'object' ? partial.enabled !== false : Boolean(partial),
      },
    },
    lintConfig,
    declaredExtensions: [...declaredExtensions],
    testPattern,
    runPattern,
    projectName: typeof project.name === 'string' ? project.name : null,
  };
}
