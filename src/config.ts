/**
 * `fx.yaml`/`fx.yml` project configuration and PenguinMod config emission.
 *
 * PenguinMod stores per-project runtime settings (framerate, stage size, turbo,
 * interpolation, ...) inside a stage comment whose final line ends with the
 * magic string ` // _twconfig_` followed by JSON. We reproduce that format
 * exactly so the settings round-trip through PenguinMod's own loader. The
 * `_twconfig_` spelling is PenguinMod's on-disk format and must not change.
 */
import * as yaml from 'js-yaml';
import type { ProjectFs } from './fs.js';
import { dirname, joinPath, normalizePath } from './paths.js';
import { configFilename, configFilenames, productName } from './brand.js';
import {
  DEFAULT_VENDOR_DIR,
  findOptionalFeature,
  isOptionalFeatureOn,
  resolveOptionalFeatureFile,
} from './feature-registry.js';
import { DEFAULT_LINT, normalizeLintConfig } from './lint/config.js';
import { closestKey, validateConfigText, yamlConfigError } from './config-diagnostics.js';
import { CONFIG_RUN_KEYS, CONFIG_SECURITY_KEYS, CONFIG_SECURITY_MODES, CONFIG_TEST_KEYS } from './config-schema.js';

export { DEFAULT_VENDOR_DIR };

export interface ProjectSettings {
  name: string;
  framerate: number;
  width: number;
  height: number;
  turbo: boolean;
  interpolation: boolean;
  hq: boolean;
  runtime: Record<string, unknown>;
  extensions: string[];
  unsandboxed: string[];
}

export const DEFAULT_PROJECT: ProjectSettings = {
  get name() {
    return `${productName()} Project`;
  },
  framerate: 30,
  width: 480,
  height: 360,
  turbo: false,
  interpolation: false,
  hq: false,
  runtime: {},
  extensions: [],
  unsandboxed: [],
};

/**
 * Deterministic defaults for tests. Virtual time is derived from
 * `ticksPerSecond`; `seed` seeds the pseudo-random generator for the run.
 */
export const DEFAULT_TESTS = {
  pattern: 'test/**/*.test.tfx',
  seed: 12345,
  timeout: 1000,
  ticksPerSecond: 30,
  failOnRuntimeError: true,
  parallel: false,
  slow: false,
};

/**
 * Deterministic defaults for runs. A run executes one entry-point
 * function and then keeps stepping the VM until every script it started has
 * finished, so `timeout` is the wall-clock budget for the whole run.
 */
export const DEFAULT_RUN = {
  pattern: 'run/**/*.run.tfx',
  seed: 12345,
  timeout: 5000,
  ticksPerSecond: 30,
  failOnRuntimeError: true,
};

/**
 * Fx-only settings that never reach PenguinMod's project runtime config.
 * Kept in a separate top-level `fx:` block in fx.yml.
 */
export interface SecuritySettings {
  /** Allow extensions and project code to use the network. */
  network: boolean;
  /** Allow project code to read the host project directory. */
  filesystem: boolean;
  /** How untrusted extensions run: sandboxed or unsandboxed. */
  extensions: 'sandboxed' | 'unsandboxed';
}

/** Strict defaults for every Fx call. */
export const DEFAULT_SECURITY: SecuritySettings = {
  network: false,
  filesystem: false,
  extensions: 'sandboxed',
};

export interface LibrarySetting {
  name: string;
  path: string;
}

export interface FxSettings {
  features: Record<string, any>;
  partialSprites: boolean;
  vendorDir: string;
  tests: any;
  run: any;
  lint: any;
  security: SecuritySettings;
  libraries: LibrarySetting[];
}

export const DEFAULT_FX: FxSettings = {
  features: {},
  partialSprites: false,
  vendorDir: 'extensions',
  tests: false,
  run: false,
  lint: { ...DEFAULT_LINT, rules: { ...DEFAULT_LINT.rules } },
  security: { ...DEFAULT_SECURITY },
  libraries: [],
};

/**
 * Normalize `fx.libraries`. A list names libraries or directories directly;
 * a mapping gives each one an explicit name. Names resolve to a file set
 * passed as `options.libraries` or to a path inside the project.
 */
export function normalizeLibraries(value: unknown): LibrarySetting[] {
  if (value == null) return [];
  if (Array.isArray(value)) {
    return value.map((raw) => {
      if (typeof raw !== 'string' || raw.trim() === '')
        throw new Error(`${configFilename()}: fx.libraries entries must be non-empty names or paths`);
      const path = raw.trim();
      const name =
        path
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .filter(Boolean)
          .pop() ?? path;
      return { name, path };
    });
  }
  if (isPlainObject(value)) {
    return Object.entries(value).map(([name, raw]) => {
      if (typeof raw !== 'string' || raw.trim() === '')
        throw new Error(`${configFilename()}: fx.libraries.${name} must be a non-empty name or path`);
      return { name: String(name), path: raw.trim() };
    });
  }
  throw new Error(`${configFilename()}: fx.libraries must be a list or mapping of names to paths`);
}

function unknownSettingHint(key: string, allowed: Iterable<string>): string {
  const suggestion = closestKey(key, allowed);
  return suggestion ? `. Did you mean "${suggestion}" instead?` : '';
}

/**
 * Normalize the `fx.tests` setting.
 *
 * `true` enables testing with the defaults, `false` (or an absent key)
 * disables it, and a mapping may override any default. The mapping form is
 * what enabling test features writes and later edits by hand.
 *
 * @param {unknown} value
 * @returns {false | (typeof DEFAULT_TESTS & {enabled: true})}
 */
export function normalizeTestConfig(value: any) {
  if (value == null || value === false) return false;
  if (value === true) return { enabled: true, ...DEFAULT_TESTS };
  if (!isPlainObject(value)) throw new Error(`${configFilename()}: fx.tests must be true, false, or a mapping`);

  const unknown = Object.keys(value).filter((key) => !CONFIG_TEST_KEYS.includes(key));
  if (unknown.length)
    throw new Error(
      `${configFilename()}: unknown fx.tests setting(s): ${unknown
        .map((key) => `"${key}"`)
        .join(', ')}${unknownSettingHint(unknown[0] as string, CONFIG_TEST_KEYS)}`,
    );

  // A mapping may stay in the file while the feature is off, so switching it
  // back on does not lose the configured pattern, timeout, and so on.
  if (value.enabled === false) return false;

  const tests = { enabled: true, ...DEFAULT_TESTS };
  if (value.pattern != null) {
    if (typeof value.pattern !== 'string' || value.pattern.trim() === '')
      throw new Error(`${configFilename()}: fx.tests.pattern must be a glob`);
    tests.pattern = value.pattern.trim();
  }
  if (value.seed != null) {
    const seed = Number(value.seed);
    if (!Number.isFinite(seed)) throw new Error(`${configFilename()}: fx.tests.seed must be a number`);
    tests.seed = seed;
  }
  if (value.timeout != null) {
    const timeout = Number(value.timeout);
    if (!Number.isFinite(timeout) || timeout <= 0)
      throw new Error(`${configFilename()}: fx.tests.timeout must be a positive number of milliseconds`);
    tests.timeout = timeout;
  }
  if (value.ticksPerSecond != null) {
    const ticks = Number(value.ticksPerSecond);
    if (!Number.isFinite(ticks) || ticks <= 0)
      throw new Error(`${configFilename()}: fx.tests.ticksPerSecond must be positive`);
    tests.ticksPerSecond = ticks;
  }
  if (value.failOnRuntimeError != null) tests.failOnRuntimeError = Boolean(value.failOnRuntimeError);
  if (value.parallel != null) tests.parallel = Boolean(value.parallel);
  if (value.slow != null) tests.slow = Boolean(value.slow);
  return tests;
}

/**
 * Normalize the `fx.run` setting.
 *
 * `true` enables running with the defaults, `false` (or an absent key)
 * disables it, and a mapping may override any default. The mapping form is
 * what enabling run features writes and later edits by hand.
 *
 * @param {unknown} value
 * @returns {false | (typeof DEFAULT_RUN & {enabled: true})}
 */
export function normalizeRunConfig(value: any) {
  if (value == null || value === false) return false;
  if (value === true) return { enabled: true, ...DEFAULT_RUN };
  if (!isPlainObject(value)) throw new Error(`${configFilename()}: fx.run must be true, false, or a mapping`);

  const unknown = Object.keys(value).filter((key) => !CONFIG_RUN_KEYS.includes(key));
  if (unknown.length)
    throw new Error(
      `${configFilename()}: unknown fx.run setting(s): ${unknown
        .map((key) => `"${key}"`)
        .join(', ')}${unknownSettingHint(unknown[0] as string, CONFIG_RUN_KEYS)}`,
    );

  // See normalizeTestConfig: a disabled mapping keeps its settings.
  if (value.enabled === false) return false;

  const run = { enabled: true, ...DEFAULT_RUN };
  if (value.pattern != null) {
    if (typeof value.pattern !== 'string' || value.pattern.trim() === '')
      throw new Error(`${configFilename()}: fx.run.pattern must be a glob`);
    run.pattern = value.pattern.trim();
  }
  if (value.seed != null) {
    const seed = Number(value.seed);
    if (!Number.isFinite(seed)) throw new Error(`${configFilename()}: fx.run.seed must be a number`);
    run.seed = seed;
  }
  if (value.timeout != null) {
    const timeout = Number(value.timeout);
    if (!Number.isFinite(timeout) || timeout <= 0)
      throw new Error(`${configFilename()}: fx.run.timeout must be a positive number of milliseconds`);
    run.timeout = timeout;
  }
  if (value.ticksPerSecond != null) {
    const ticks = Number(value.ticksPerSecond);
    if (!Number.isFinite(ticks) || ticks <= 0)
      throw new Error(`${configFilename()}: fx.run.ticksPerSecond must be positive`);
    run.ticksPerSecond = ticks;
  }
  if (value.failOnRuntimeError != null) run.failOnRuntimeError = Boolean(value.failOnRuntimeError);
  return run;
}

/** Source schemes that identify a remote extension. */
const REMOTE_SOURCE = /^https?:\/\//i;
const DATA_SOURCE = /^data:/i;

/** True for http(s) extension sources. */
function isRemoteSource(source: unknown): boolean {
  return REMOTE_SOURCE.test(String(source));
}

/** True for embedded data-URI extension sources. */
function isDataSource(source: unknown): boolean {
  return DATA_SOURCE.test(String(source));
}

/** Localhost/loopback URLs can point at a development server that changes. */
export function isLocalhostSource(source: unknown): boolean {
  if (!isRemoteSource(source)) return false;
  try {
    const url = new URL(String(source));
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return (
      host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::1' || /^127\./.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * Normalize one `vendor:` entry. A string is shorthand for `{ url }`; a
 * mapping may add `unsandboxed`, `volatile` and any future fields.
 *
 * @param {string} name
 * @param {unknown} raw
 * @returns {object}
 */
export function normalizeVendorEntry(name: string, raw: any): any {
  const key = String(name);
  let source: any;
  let options: Record<string, any> = {};
  if (typeof raw === 'string' || typeof raw === 'number') {
    source = String(raw);
  } else if (isPlainObject(raw)) {
    source = raw.url ?? raw.source ?? raw.path ?? raw.file;
    options = { ...raw };
  } else {
    throw new Error(`${configFilename()}: vendor.${key} must be a URL, path, or mapping`);
  }
  if (typeof source !== 'string' || source.trim() === '')
    throw new Error(`${configFilename()}: vendor.${key} needs a "url" (or "source"/"path")`);
  source = source.trim();

  const remote = isRemoteSource(source);
  const local = !remote && !isDataSource(source);
  const unsandboxed =
    options.unsandboxed === true || (typeof options.unsandboxed === 'string' && options.unsandboxed.trim() !== '');
  const volatile = options.volatile == null ? remote && isLocalhostSource(source) : Boolean(options.volatile);

  return {
    ...options,
    name: key,
    source,
    url: source,
    remote,
    local,
    data: isDataSource(source),
    volatile,
    unsandboxed,
  };
}

/**
 * Normalize the top-level `features:` mapping. Values are file paths (or
 * `{ file }` mappings), relative to the config directory.
 *
 * @param {unknown} raw
 * @returns {Array<{name: string, file: string}>}
 */
export function normalizeFeatures(raw: Record<string, any> = {}) {
  if (raw == null) return [];
  if (!isPlainObject(raw)) throw new Error(`${configFilename()}: "features" must be a mapping`);
  return Object.entries(raw).map(([name, value]) => {
    const file =
      typeof value === 'string' ? value : isPlainObject(value) && typeof value.file === 'string' ? value.file : null;
    if (!file || file.trim() === '')
      throw new Error(`${configFilename()}: features.${name} must be a file path or { file: "<path>" }`);
    return { name: String(name), file: file.trim() };
  });
}

/**
 * Normalize the top-level `vendor:` mapping. Order is load order, so this is an
 * array rather than a plain object.
 *
 * @param {unknown} raw
 * @returns {object[]}
 */
export function normalizeVendor(raw: Record<string, any> = {}) {
  if (raw == null) return [];
  if (!isPlainObject(raw)) throw new Error(`${configFilename()}: "vendor" must be a mapping`);
  return Object.entries(raw).map(([name, entry]) => normalizeVendorEntry(name, entry));
}

/**
 * Packaging defaults. These never reach PenguinMod itself; they are handed to
 * the PenguinMod Packager when `fx package` or `fx dev` runs.
 */
export interface PackageConfig {
  target: string;
  output: string | null;
  extract: boolean;
  name: string | null;
  version: string | null;
  icon: string | null;
  custom: {
    js: string | { file: string };
    css: string | { file: string };
    html: string | { file: string };
  };
  options: Record<string, any>;
}

export const DEFAULT_PACKAGE: PackageConfig = {
  target: 'html',
  output: null,
  extract: false,
  name: null,
  version: null,
  icon: null,
  custom: { js: '', css: '', html: '' },
  options: {},
};

/** Friendly target names mapped onto the packager's environment identifiers. */
export const PACKAGE_TARGET_ALIASES: Record<string, string> = {
  html: 'html',
  zip: 'zip',
  'zip-one-asset': 'zip-one-asset',
  windows: 'electron-win64',
  win: 'electron-win64',
  macos: 'electron-mac',
  mac: 'electron-mac',
  linux: 'electron-linux64',
};

/**
 * Top-level packager options we accept directly inside `package:`. Everything
 * else belongs under `package.options`.
 */
const PACKAGE_OPTION_KEYS = new Set([
  'turbo',
  'interpolation',
  'framerate',
  'highQualityPen',
  'maxClones',
  'fencing',
  'miscLimits',
  'dangerousOptimizations',
  'stageWidth',
  'stageHeight',
  'resizeMode',
  'autoplay',
  'username',
  'closeWhenStopped',
  'projectId',
  'appearance',
  'loadingScreen',
  'controls',
  'monitors',
  'penguinmod',
  'compiler',
  'packagedRuntime',
  'optimizeCode',
  'removeDefaultFonts',
  'app',
  'chunks',
  'cloudVariables',
  'cursor',
  'extensions',
  'bakeExtensions',
  'maxTextureDimension',
]);

const PACKAGE_SHORTHANDS = {
  fps: 'framerate',
  width: 'stageWidth',
  height: 'stageHeight',
};

const PACKAGE_SPECIAL_KEYS = new Set(['target', 'output', 'extract', 'name', 'version', 'icon', 'custom', 'options']);

function isPlainObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function mergePlain(target: any, source: any): any {
  for (const [key, value] of Object.entries(source || {})) {
    if (isPlainObject(value) && isPlainObject(target[key])) mergePlain(target[key], value);
    else target[key] = value;
  }
  return target;
}

/** @param {unknown} value @param {string} label */
function normalizeTextSource(value: unknown, label: string): string | { file: string } {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (isPlainObject(value) && typeof value.file === 'string' && value.file) return { file: value.file };
  throw new Error(`${configFilename()}: ${label} must be text or { file: "<path>" }`);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePackageTarget(value: unknown): string {
  if (value == null || value === '') return DEFAULT_PACKAGE.target;
  if (typeof value !== 'string') throw new Error(`${configFilename()}: package.target must be a string`);
  const key = value.toLowerCase();
  return PACKAGE_TARGET_ALIASES[key] ?? key;
}

/**
 * @param {object} raw parsed YAML `package` mapping
 * @returns {typeof DEFAULT_PACKAGE}
 */
export function normalizePackage(raw: Record<string, any> = {}) {
  if (!isPlainObject(raw)) throw new Error(`${configFilename()}: "package" must be a mapping`);

  const unknown = Object.keys(raw).filter(
    (key) => !PACKAGE_SPECIAL_KEYS.has(key) && !PACKAGE_OPTION_KEYS.has(key) && !Object.hasOwn(PACKAGE_SHORTHANDS, key),
  );
  if (unknown.length)
    throw new Error(
      `${configFilename()}: unknown package setting(s): ${unknown
        .map((key) => `"${key}"`)
        .join(', ')}${unknownSettingHint(unknown[0] as string, [
        ...PACKAGE_SPECIAL_KEYS,
        ...PACKAGE_OPTION_KEYS,
        ...Object.keys(PACKAGE_SHORTHANDS),
      ])}. Put raw packager options under "package.options".`,
    );

  const pkg: PackageConfig = {
    ...DEFAULT_PACKAGE,
    custom: { ...DEFAULT_PACKAGE.custom },
    options: {},
  };
  pkg.target = normalizePackageTarget(raw.target);
  if (raw.output != null) pkg.output = String(raw.output);
  if (raw.extract != null) pkg.extract = Boolean(raw.extract);
  if (raw.name != null) pkg.name = String(raw.name);
  if (raw.version != null) pkg.version = String(raw.version);
  if (raw.icon != null) {
    if (typeof raw.icon === 'string' && raw.icon) pkg.icon = raw.icon;
    else if (isPlainObject(raw.icon) && typeof raw.icon.file === 'string') pkg.icon = raw.icon.file;
    else throw new Error(`${configFilename()}: package.icon must be a file path or { file: "<path>" }`);
  }

  if (raw.custom != null) {
    if (!isPlainObject(raw.custom)) throw new Error(`${configFilename()}: "package.custom" must be a mapping`);
    const unknownCustom = Object.keys(raw.custom).filter((key) => !['js', 'css', 'html'].includes(key));
    if (unknownCustom.length)
      throw new Error(
        `${configFilename()}: unknown package.custom setting(s): ${unknownCustom.map((key) => `"${key}"`).join(', ')}`,
      );
    for (const key of ['js', 'css', 'html'])
      (pkg.custom as Record<string, any>)[key] = normalizeTextSource(raw.custom[key], `package.custom.${key}`);
  }

  for (const [key, option] of Object.entries(PACKAGE_SHORTHANDS)) {
    if (raw[key] !== undefined) pkg.options[option] = raw[key];
  }
  for (const key of PACKAGE_OPTION_KEYS) {
    if (raw[key] === undefined) continue;
    if (isPlainObject(raw[key]) && isPlainObject(pkg.options[key])) mergePlain(pkg.options[key], raw[key]);
    else pkg.options[key] = raw[key];
  }
  if (raw.options != null) {
    if (!isPlainObject(raw.options)) throw new Error(`${configFilename()}: "package.options" must be a mapping`);
    mergePlain(pkg.options, raw.options);
  }

  return pkg;
}

/** PenguinMod's stage-comment magic string (unchanged on disk). */
export const CONFIG_MAGIC = ' // _twconfig_';

const COMMENT_PREAMBLE =
  'Configuration for https://penguinmod.com/\n' +
  "You can move, resize, and minimize this comment, but don't edit it by hand. " +
  'This comment can be deleted to remove the stored settings.';

/**
 * @param {object} raw parsed YAML `project` mapping
 * @returns {typeof DEFAULT_PROJECT}
 */
export function normalizeProject(raw: Record<string, any> = {}) {
  const project = { ...DEFAULT_PROJECT };

  if (raw.name != null) project.name = String(raw.name);
  if (raw.fps != null) project.framerate = Number(raw.fps);
  else if (raw.framerate != null) project.framerate = Number(raw.framerate);
  if (raw.width != null) project.width = Number(raw.width);
  if (raw.height != null) project.height = Number(raw.height);
  if (raw.turbo != null) project.turbo = Boolean(raw.turbo);
  if (raw.interpolation != null) project.interpolation = Boolean(raw.interpolation);
  else if (raw.interpolate != null) project.interpolation = Boolean(raw.interpolate);
  if (raw.hq != null || raw.hqPen != null) project.hq = Boolean(raw.hq ?? raw.hqPen);
  if (raw.runtime && typeof raw.runtime === 'object') project.runtime = raw.runtime;
  if (Array.isArray(raw.extensions)) project.extensions = raw.extensions.map(String);
  if (Array.isArray(raw.unsandboxed)) project.unsandboxed = raw.unsandboxed.map(String);
  else if (raw.unsandboxed != null) project.unsandboxed = [String(raw.unsandboxed)];

  return project;
}

/**
 * Normalize the central `fx.features` mapping. The mapping keeps each
 * feature's own value so settings survive a disable/enable cycle.
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
export function normalizeFeatureSettings(raw: Record<string, any> = {}): Record<string, any> {
  if (raw == null) return {};
  if (!isPlainObject(raw)) throw new Error(`${configFilename()}: fx.features must be a mapping`);
  return { ...raw };
}

/**
 * Normalize the `partialSprites` setting. It accepts a boolean or a mapping
 * with `enabled`, matching the other feature switches.
 */
export function normalizePartialSprites(value: unknown): boolean {
  return isOptionalFeatureOn(value);
}

/**
 * Extension entries declared under `fx.features` that resolve to a file.
 * Core features never appear here. `true` uses the bundled file under the
 * project's vendor directory; unknown names must supply a file path so
 * project-local extensions can use the new key too.
 */
export function featureEntriesFromSettings(settings: Record<string, any> = {}, vendorDir = DEFAULT_VENDOR_DIR) {
  const entries: Array<{ name: string; file: string }> = [];
  for (const [name, value] of Object.entries(settings || {})) {
    const feature = findOptionalFeature(name);
    if (feature?.core || !isOptionalFeatureOn(value)) continue;
    entries.push({
      name,
      file: resolveOptionalFeatureFile(name, value, vendorDir),
    });
  }
  return entries;
}

/**
 * Names that `fx.features` explicitly switches off. A matching legacy entry is
 * dropped, so the effective feature list never contains a disabled feature.
 */
export function disabledFeatureNames(settings: Record<string, any> = {}): string[] {
  return Object.entries(settings || {})
    .filter(([, value]) => !isOptionalFeatureOn(value))
    .map(([name]) => name);
}

/**
 * Merge extension entries, with `override` (the new key) winning over `base`
 * (the legacy top-level `features:` list). Names in `disabled` are removed
 * from `base` entirely, so an explicit `false` still wins.
 */
export function mergeFeatureEntries(base: any[] = [], override: any[] = [], disabled: string[] = []): any[] {
  const off = new Set(disabled.map(String));
  const merged = base.filter((entry) => !off.has(entry.name)).map((entry) => ({ ...entry }));
  for (const entry of override) {
    const index = merged.findIndex((candidate) => candidate.name === entry.name);
    if (index === -1) merged.push({ ...entry });
    else merged[index] = { ...entry };
  }
  return merged;
}

/**
 * Validate and normalize the `fx.security` block. Missing keys keep the strict
 * default; call options can override them for a single call.
 */
export function normalizeSecurity(
  raw: unknown,
  makeError: (message: string) => Error = (message) => new Error(message),
): SecuritySettings {
  const security = { ...DEFAULT_SECURITY };
  if (raw == null) return security;
  if (!isPlainObject(raw)) throw makeError('fx.security must be a mapping');
  const unknown = Object.keys(raw).filter((key) => !CONFIG_SECURITY_KEYS.includes(key));
  if (unknown.length)
    throw makeError(
      `unknown fx.security setting(s): ${unknown.map((key) => `"${key}"`).join(', ')}${unknownSettingHint(
        unknown[0] as string,
        CONFIG_SECURITY_KEYS,
      )}`,
    );
  if (raw.network !== undefined) {
    if (typeof raw.network !== 'boolean') throw makeError('fx.security.network must be true or false');
    security.network = raw.network;
  }
  if (raw.filesystem !== undefined) {
    if (typeof raw.filesystem !== 'boolean') throw makeError('fx.security.filesystem must be true or false');
    security.filesystem = raw.filesystem;
  }
  if (raw.extensions !== undefined) {
    if (!CONFIG_SECURITY_MODES.includes(raw.extensions))
      throw makeError('fx.security.extensions must be "sandboxed" or "unsandboxed"');
    security.extensions = raw.extensions;
  }
  return security;
}

/**
 * @param {object} raw parsed YAML `fx` mapping
 * @returns {typeof DEFAULT_FX}
 */
export function normalizeFx(raw: Record<string, any> = {}) {
  const fx = {
    ...DEFAULT_FX,
    lint: { ...DEFAULT_LINT, rules: {} },
    security: { ...DEFAULT_SECURITY },
  };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (raw.features !== undefined) fx.features = normalizeFeatureSettings(raw.features);
    const features = fx.features || {};

    if (raw.vendorDir != null) {
      if (typeof raw.vendorDir !== 'string' || raw.vendorDir.trim() === '')
        throw new Error(`${configFilename()}: fx.vendorDir must be a path`);
      fx.vendorDir = raw.vendorDir.trim();
    }

    // `fx.features` is the canonical switch. When it names a feature, it wins
    // over the older `fx.<name>` setting; otherwise the old setting still
    // applies, so existing projects keep working unchanged.
    if (Object.hasOwn(features, 'tests')) fx.tests = normalizeTestConfig(features.tests);
    else if (raw.tests !== undefined) fx.tests = normalizeTestConfig(raw.tests);

    if (Object.hasOwn(features, 'run')) fx.run = normalizeRunConfig(features.run);
    else if (raw.run !== undefined) fx.run = normalizeRunConfig(raw.run);

    if (Object.hasOwn(features, 'partialSprites')) fx.partialSprites = normalizePartialSprites(features.partialSprites);
    else if (raw.partialSprites != null) fx.partialSprites = Boolean(raw.partialSprites);

    if (raw.security !== undefined) fx.security = normalizeSecurity(raw.security);

    if (raw.libraries !== undefined) fx.libraries = normalizeLibraries(raw.libraries);

    fx.lint = normalizeLintConfig(raw.lint, (message) => new Error(`${configFilename()}: ${message}`));
  }
  return fx;
}

/**
 * Parse a YAML config string.
 * @param {string} text
 * @param {string} [file] config filename for error messages; defaults to the brand filename
 * @returns {{project: typeof DEFAULT_PROJECT, fx: typeof DEFAULT_FX, package: typeof DEFAULT_PACKAGE, vendor: object[], vendorDir: string, raw: object}}
 */
export function parseConfig(text: string, file = configFilename()) {
  let raw: Record<string, any>;
  try {
    raw = (yaml.load(text) || {}) as Record<string, any>;
  } catch (error) {
    throw yamlConfigError(error, file);
  }
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new Error(`${configFilename()} must contain a mapping at the top level`);
  const diagnostics = validateConfigText(text, { file });
  if (raw.fx != null && (typeof raw.fx !== 'object' || Array.isArray(raw.fx)))
    throw new Error(`${configFilename()} must contain an "fx" mapping`);
  const fx = normalizeFx(raw.fx || {});
  // `vendorDir` is documented at the top level, but accepting it under `fx:`
  // keeps older drafts and long configs working.
  if (raw.vendorDir != null) {
    if (typeof raw.vendorDir !== 'string' || raw.vendorDir.trim() === '')
      throw new Error(`${configFilename()}: vendorDir must be a path`);
    fx.vendorDir = raw.vendorDir.trim();
  }
  return {
    project: normalizeProject(raw.project || {}),
    fx,
    package: normalizePackage(raw.package || {}),
    vendor: normalizeVendor(raw.vendor || {}),
    features: mergeFeatureEntries(
      normalizeFeatures(raw.features || {}),
      featureEntriesFromSettings(fx.features, fx.vendorDir),
      disabledFeatureNames(fx.features),
    ),
    vendorDir: fx.vendorDir,
    raw,
    diagnostics,
  };
}

/**
 * Find the nearest `fx.yaml`/`fx.yml`, walking up from `dir`.
 * This lets a project keep its config at the repository root while sources
 * live in `src/`.
 * @param fs project filesystem
 * @param dir directory to start from
 */
export function findConfigPath(fs: ProjectFs, dir: string): string | null {
  let current = normalizePath(dir);
  for (;;) {
    for (const name of configFilenames()) {
      const candidate = joinPath(current, name);
      if (fs.exists(candidate)) return candidate;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * Find and load `fx.yaml`/`fx.yml` from a directory (or any of
 * its ancestors).
 * @param fs project filesystem
 * @param dir directory (or an ancestor) holding the config
 */
export function loadConfigFrom(fs: ProjectFs, dir: string) {
  const found = findConfigPath(fs, dir);
  if (found) {
    const {
      project,
      fx,
      package: pkg,
      vendor,
      features,
      vendorDir,
      raw,
      diagnostics,
    } = parseConfig(fs.readText(found), found);
    return {
      project,
      fx,
      package: pkg,
      vendor,
      features,
      vendorDir,
      raw,
      diagnostics,
      path: found,
    };
  }
  return {
    project: { ...DEFAULT_PROJECT },
    fx: { ...DEFAULT_FX },
    package: normalizePackage({}),
    vendor: [],
    features: [],
    vendorDir: DEFAULT_VENDOR_DIR,
    raw: {},
    diagnostics: [],
    path: null,
  };
}

/**
 * Build the differing-from-default config payload. Matches the shape produced
 * by PenguinMod's `runtime.storeProjectOptions()`.
 */
export function configPayload(project: Record<string, any>) {
  const out: Record<string, unknown> = {};
  if (project.framerate && project.framerate !== DEFAULT_PROJECT.framerate) out.framerate = project.framerate;
  if (project.turbo) out.turbo = true;
  if (project.interpolation) out.interpolation = true;
  if (project.hq) out.hq = true;
  if (project.width && project.width !== DEFAULT_PROJECT.width) out.width = project.width;
  if (project.height && project.height !== DEFAULT_PROJECT.height) out.height = project.height;

  const defaultRuntime: Record<string, unknown> = {
    maxClones: 300,
    miscLimits: true,
    fencing: true,
  };
  const runtime: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(project.runtime || {})) {
    if (value !== defaultRuntime[key]) runtime[key] = value;
  }
  if (Object.keys(runtime).length) out.runtimeOptions = runtime;

  return out;
}

/**
 * Full text for the stage config comment, or null when everything is at its
 * default.
 * @param {typeof DEFAULT_PROJECT} project
 * @returns {string|null}
 */
export function configComment(project: Record<string, any>) {
  const payload = configPayload(project);
  if (Object.keys(payload).length === 0) return null;
  return `${COMMENT_PREAMBLE}\n${JSON.stringify(payload)}${CONFIG_MAGIC}`;
}
