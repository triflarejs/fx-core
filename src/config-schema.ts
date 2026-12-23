/**
 * Machine-readable config key metadata.
 *
 * Validation, normalization and editor hosts share these lists so keys,
 * aliases and enum values have one source instead of drifting across copies.
 */

/** Top-level keys `parseConfig` reads (plus legacy aliases below). */
export const CONFIG_TOP_LEVEL_KEYS: readonly string[] = ['project', 'fx', 'package', 'vendor', 'features', 'vendorDir'];

/** Legacy top-level settings that belong under `project:`. */
export const CONFIG_TOP_LEVEL_ALIASES: Readonly<Record<string, string>> = {
  name: 'project.name',
  fps: 'project.fps',
  framerate: 'project.framerate',
  width: 'project.width',
  height: 'project.height',
  turbo: 'project.turbo',
  interpolation: 'project.interpolation',
  interpolate: 'project.interpolation',
  hq: 'project.hq',
  hqPen: 'project.hq',
  runtime: 'project.runtime',
  extensions: 'project.extensions',
  unsandboxed: 'project.unsandboxed',
};

/** Keys accepted inside `project:`. */
export const CONFIG_PROJECT_KEYS: readonly string[] = [
  'name',
  'fps',
  'framerate',
  'width',
  'height',
  'turbo',
  'interpolation',
  'interpolate',
  'hq',
  'hqPen',
  'runtime',
  'extensions',
  'unsandboxed',
];

/** Old `project:` spellings and their current names. */
export const CONFIG_PROJECT_ALIASES: Readonly<Record<string, string>> = {
  interpolate: 'interpolation',
  hqPen: 'hq',
};

/** Keys accepted inside `fx:`. */
export const CONFIG_FX_KEYS: readonly string[] = [
  'version',
  'features',
  'tests',
  'run',
  'partialSprites',
  'security',
  'lint',
  'vendorDir',
  'libraries',
];

/** Keys accepted inside one `vendor:` entry. */
export const CONFIG_VENDOR_KEYS: readonly string[] = [
  'url',
  'source',
  'path',
  'file',
  'unsandboxed',
  'volatile',
  'sandbox',
  'name',
];

/** Keys accepted inside `fx.lint:`. */
export const CONFIG_LINT_KEYS: readonly string[] = ['extends', 'rules'];

/** Severity spellings accepted in `fx.lint.rules` (and `--rule`). */
export const CONFIG_LINT_LEVEL_ALIASES = {
  error: 'error',
  warn: 'warning',
  warning: 'warning',
  off: 'off',
  none: 'off',
} as const;

/** Accepted lint rule level names. */
export const CONFIG_LINT_LEVELS: readonly string[] = Object.keys(CONFIG_LINT_LEVEL_ALIASES);

/** Keys accepted inside `fx.security:`. */
export const CONFIG_SECURITY_KEYS: readonly string[] = ['network', 'filesystem', 'extensions'];

/** Modes accepted by `fx.security.extensions`. */
export const CONFIG_SECURITY_MODES: readonly string[] = ['sandboxed', 'unsandboxed'];

/** Keys accepted inside `fx.tests`. */
export const CONFIG_TEST_KEYS: readonly string[] = [
  'enabled',
  'pattern',
  'seed',
  'timeout',
  'ticksPerSecond',
  'failOnRuntimeError',
  'parallel',
  'slow',
];

/** Keys accepted inside `fx.run`. */
export const CONFIG_RUN_KEYS: readonly string[] = [
  'enabled',
  'pattern',
  'seed',
  'timeout',
  'ticksPerSecond',
  'failOnRuntimeError',
];

/** All config key groups in one object for schema generation. */
export const CONFIG_KEYS = {
  topLevel: CONFIG_TOP_LEVEL_KEYS,
  project: CONFIG_PROJECT_KEYS,
  fx: CONFIG_FX_KEYS,
  vendor: CONFIG_VENDOR_KEYS,
  lint: CONFIG_LINT_KEYS,
  security: CONFIG_SECURITY_KEYS,
  tests: CONFIG_TEST_KEYS,
  run: CONFIG_RUN_KEYS,
} as const;
