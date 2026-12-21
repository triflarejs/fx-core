/**
 * Registry of Fx's optional features.
 *
 * Every optional feature is described here, and only here. Config
 * normalization, extension resolution, the compiler and the linter read this
 * registry, so adding a feature does not mean teaching each subsystem about it
 * separately.
 *
 * A feature is either:
 *
 * - `core`: built into Fx and switched by `fx.features.<name>`.
 * - `extension`: backed by a bundled JavaScript extension. Enabling it writes
 *   that source into the project, so the project owns and pins the code.
 */
import { configFilename } from './brand.js';
import { FeatureError } from './errors.js';
import { FX_JSON_SOURCE, FX_TEMPVARS_SOURCE } from './feature-sources.js';

/** Default directory that receives bundled feature extensions. */
export const DEFAULT_VENDOR_DIR = 'extensions';

export type OptionalFeatureKind = 'core' | 'extension';

export interface OptionalFeature {
  /** Feature name used under `fx.features`. */
  name: string;
  /** Human-readable name for lists and messages. */
  title: string;
  /** One-line description for feature lists. */
  summary: string;
  /** Whether Fx implements the feature itself or bundles an extension. */
  kind: OptionalFeatureKind;
  /** True for a core feature. Kept for simple filtering. */
  core: boolean;
  /** Host command that uses a core feature, when there is one. */
  command?: string;
  /** Extension id for an extension-backed feature. */
  extensionId?: string;
  /** File name written into the project for an extension feature. */
  filename?: string;
  /** Catalog prefix for blocks the bundled extension provides. */
  catalogPrefix?: string;
  /** Bundled extension source text for an extension feature. */
  source?: string;
}

export const OPTIONAL_FEATURES: Readonly<Record<string, OptionalFeature>> = {
  json: {
    name: 'json',
    title: 'JSON',
    summary: 'Write and read JSON values with object and array syntax.',
    kind: 'extension',
    core: false,
    extensionId: 'json',
    filename: 'fx-json.js',
    catalogPrefix: 'json',
    source: FX_JSON_SOURCE,
  },
  partialSprites: {
    name: 'partialSprites',
    title: 'Partial Sprites',
    summary: 'Add to a sprite from more than one source file.',
    kind: 'core',
    core: true,
  },
  run: {
    name: 'run',
    title: 'Running',
    summary: 'Run headless entry points with `fx run`.',
    kind: 'core',
    core: true,
    command: 'run',
  },
  temporaryvariables: {
    name: 'temporaryvariables',
    title: 'Temporary Variables',
    summary: 'Disposable per-thread and per-run variables.',
    kind: 'extension',
    core: false,
    extensionId: 'fxTempVars',
    filename: 'fx-tempvars.js',
    catalogPrefix: 'tempvars',
    source: FX_TEMPVARS_SOURCE,
  },
  tests: {
    name: 'tests',
    title: 'Testing',
    summary: 'Write project tests and run them with `fx test`.',
    kind: 'core',
    core: true,
    command: 'test',
  },
};

/** Core features, kept as a derived view for callers that only need those. */
export const CORE_FEATURES: Readonly<Record<string, OptionalFeature>> = Object.fromEntries(
  Object.entries(OPTIONAL_FEATURES).filter(([, feature]) => feature.core),
);

/** List feature names in a stable order for help and error messages. */
export function optionalFeatureNames(): string[] {
  return Object.keys(OPTIONAL_FEATURES).sort();
}

/** Core feature names in a stable order. */
export function coreFeatureNames(): string[] {
  return optionalFeatureNames().filter((name) => OPTIONAL_FEATURES[name]?.core);
}

/** Find one feature by name, or null when it is not registered. */
export function findOptionalFeature(name: unknown): OptionalFeature | null {
  const key = String(name ?? '');
  return Object.hasOwn(OPTIONAL_FEATURES, key) ? (OPTIONAL_FEATURES[key] as OptionalFeature) : null;
}

/** Resolve one feature by name; unknown names throw. */
export function getOptionalFeature(name: unknown): OptionalFeature {
  const key = String(name ?? '');
  const feature = findOptionalFeature(key);
  if (!feature)
    throw new FeatureError(
      `Unknown optional feature ${JSON.stringify(key)}. Available features: ${optionalFeatureNames().join(', ')}.`,
    );
  return feature;
}

/** Find the feature that owns an extension id, or null. */
export function optionalFeatureForExtension(extensionId: unknown): OptionalFeature | null {
  const id = String(extensionId ?? '');
  for (const feature of Object.values(OPTIONAL_FEATURES)) {
    if (feature.extensionId === id) return feature;
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Whether a feature setting turns the feature on. */
export function isOptionalFeatureOn(value: unknown): boolean {
  if (value == null || value === false) return false;
  if (isPlainObject(value)) return value.enabled !== false;
  return Boolean(value);
}

function cleanVendorDir(vendorDir: unknown): string {
  return String(vendorDir ?? DEFAULT_VENDOR_DIR)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
}

/**
 * Default project file for an extension feature, relative to the config file.
 * Core features have no file and return null.
 */
export function defaultOptionalFeatureFile(name: unknown, vendorDir: unknown = DEFAULT_VENDOR_DIR): string | null {
  const feature = getOptionalFeature(name);
  if (!feature.filename) return null;
  const dir = cleanVendorDir(vendorDir);
  return `./${dir ? `${dir}/` : ''}${feature.filename}`;
}

/**
 * Resolve the project file that a `fx.features.<name>` value names.
 *
 * `true` uses the bundled file under `vendorDir`; a string or `{ file }` pins
 * an explicit path. Unknown feature names are accepted only with a file path,
 * so project-local extensions can use the new key too.
 */
export function resolveOptionalFeatureFile(
  name: unknown,
  value: unknown,
  vendorDir: unknown = DEFAULT_VENDOR_DIR,
): string {
  const key = String(name ?? '');
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (isPlainObject(value) && typeof value.file === 'string' && value.file.trim()) return value.file.trim();
  const feature = findOptionalFeature(key);
  if (value === true && feature?.filename) return defaultOptionalFeatureFile(key, vendorDir) as string;
  if (feature)
    throw new FeatureError(
      `${configFilename()}: fx.features.${key} must be true, false, a file path, or { file: "<path>" }`,
    );
  throw new FeatureError(`${configFilename()}: fx.features.${key} is not a known feature and needs a file path`);
}

function settingFromFx(fx: unknown, name: string): unknown {
  if (!isPlainObject(fx)) return undefined;
  if (isPlainObject(fx.features) && Object.hasOwn(fx.features, name)) return fx.features[name];
  return Object.hasOwn(fx, name) ? fx[name] : undefined;
}

/**
 * Read one feature's raw setting from a loaded config or an `fx` settings
 * object. `fx.features` wins over the older `fx.<name>` keys.
 */
export function optionalFeatureSetting(config: unknown, name: unknown): unknown {
  const key = getOptionalFeature(name).name;
  const fx = isPlainObject(config) && isPlainObject(config.fx) ? config.fx : config;
  return settingFromFx(fx, key);
}

/**
 * Whether a feature is enabled in a loaded config, or in an `fx` settings
 * object.
 */
export function optionalFeatureEnabled(config: unknown, name: unknown): boolean {
  const feature = getOptionalFeature(name);
  const fx = isPlainObject(config) && isPlainObject(config.fx) ? config.fx : config;
  if (feature.core) return isOptionalFeatureOn(settingFromFx(fx, feature.name));
  const entries = isPlainObject(config) && Array.isArray(config.features) ? config.features : [];
  if (entries.some((entry: any) => entry && String(entry.name) === feature.name)) return true;
  return isOptionalFeatureOn(settingFromFx(fx, feature.name));
}

/** Bundled extension source for an extension feature. Core features have none. */
export function optionalFeatureSource(name: unknown): string {
  const feature = getOptionalFeature(name);
  if (!feature.source) throw new FeatureError(`${feature.title} is built into Fx and has no bundled extension source.`);
  return feature.source;
}
