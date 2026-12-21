/**
 * Optional feature operations on a virtual project file set.
 *
 * The registry in `feature-registry.ts` defines each feature. These helpers
 * enable, disable, update and migrate features without touching the host disk:
 * they read and write through the caller's {@link ProjectFs}, so Node hosts,
 * browser editors and tests share the same behavior. Hosts keep prompts,
 * backups, overwrite policy UI and disk persistence around these calls.
 */
import { configFilename } from './brand.js';
import { findConfigPath, parseConfig } from './config.js';
import { FeatureError } from './errors.js';
import {
  readFeatureSetting,
  readTopLevelFeatureEntries,
  removeFeatureEntry,
  removeFeatureSetting,
  removeFxKey,
  removeTopLevelKey,
  setFeatureSetting,
} from './feature-config.js';
import {
  DEFAULT_VENDOR_DIR,
  coreFeatureNames,
  getOptionalFeature,
  optionalFeatureEnabled,
  optionalFeatureSource,
  type OptionalFeature,
} from './feature-registry.js';
import type { ProjectFs } from './fs.js';
import { basename, dirname, isInside, joinPath, normalizePath, relativePath, resolvePath } from './paths.js';

const encoder = new TextEncoder();

export interface FeatureConfigLocation {
  /** Virtual path to `fx.yaml` or `fx.yml`. Defaults to the nearest config in `configDir`. */
  configPath?: string;
  /** Virtual directory to search for `fx.yaml`/`fx.yml`, or where to create it. */
  configDir?: string;
}

export interface EnableOptionalFeatureOptions extends FeatureConfigLocation {
  name: string;
  /** Directory that receives bundled extension sources. */
  vendorDir?: string;
  /** Replace an installed extension copy with different contents. */
  force?: boolean;
}

export interface EnableOptionalFeatureResult {
  feature: OptionalFeature;
  name: string;
  file: string | null;
  path: string | null;
  changed: boolean;
  configChanged: boolean;
}

export interface DisableOptionalFeatureOptions extends FeatureConfigLocation {
  name: string;
}

export interface DisableOptionalFeatureResult {
  feature: OptionalFeature;
  name: string;
  file: string | null;
  path: string | null;
  changed: boolean;
  configChanged: boolean;
  fileRemoved: boolean;
  filePreserved: boolean;
  warning: string | null;
}

export interface UpdateOptionalFeatureOptions extends FeatureConfigLocation {
  name: string;
  /** Report what would change without writing files. */
  dryRun?: boolean;
}

export interface UpdateOptionalFeatureResult {
  feature: OptionalFeature;
  name: string;
  file: string;
  path: string;
  changed: boolean;
  dryRun: boolean;
}

export interface MigrateOptionalFeatureConfigOptions extends FeatureConfigLocation {
  dryRun?: boolean;
}

export interface MigrateOptionalFeatureConfigResult {
  migrated: string[];
  conflicts: string[];
  changed: boolean;
  dryRun: boolean;
  configPath: string;
}

interface ConfigContext {
  configPath: string;
  configDir: string;
  text: string;
  exists: boolean;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** Project-facing path with a leading `./`. */
function relativeProjectPath(configDir: string, target: string): string {
  const rel = relativePath(configDir, target);
  if (rel === '') return '.';
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/**
 * Resolve a feature file path and refuse anything that escapes the config
 * directory. A relative path is walked segment by segment so a `..` cannot
 * silently clamp at the virtual root and look like an in-project path.
 */
function resolveInside(configDir: string, target: string, label: string): string {
  const base = resolvePath('/', configDir);
  const raw = String(target).replace(/\\/g, '/');
  const fail = () => {
    throw new FeatureError(
      `Refusing to use ${label} ${JSON.stringify(target)}: it must be inside the project directory`,
    );
  };
  let resolved: string;
  if (raw.startsWith('/')) {
    resolved = normalizePath(raw);
  } else {
    const segments = base.split('/').filter(Boolean);
    for (const segment of raw.split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') {
        if (segments.length === 0) fail();
        segments.pop();
      } else {
        segments.push(segment);
      }
    }
    resolved = `/${segments.join('/')}`;
  }
  if (!isInside(base, resolved) || resolved === base) fail();
  return resolved;
}

function resolveConfigContext(fs: ProjectFs, options: FeatureConfigLocation): ConfigContext {
  const explicitPath = options.configPath != null ? resolvePath('/', options.configPath) : null;
  const requestedDir =
    options.configDir != null ? resolvePath('/', options.configDir) : explicitPath ? dirname(explicitPath) : '/';
  const found = explicitPath ? null : findConfigPath(fs, requestedDir);
  const configPath = explicitPath ?? found ?? joinPath(requestedDir, configFilename());
  const configDir = dirname(configPath);
  const exists = fs.exists(configPath) && !fs.isDirectory(configPath);
  return {
    configPath,
    configDir,
    text: exists ? fs.readText(configPath) : '',
    exists,
  };
}

/** Validate and write a config change. Returns whether the text changed. */
function writeConfigText(fs: ProjectFs, context: ConfigContext, nextText: string): boolean {
  if (nextText === context.text) return false;
  parseConfig(nextText);
  fs.writeText(context.configPath, nextText);
  return true;
}

function enabledExtensionEntry(text: string, name: string): any {
  const loaded = parseConfig(text);
  return (loaded.features as Array<{ name: string; file: string }>).find((entry) => entry.name === name) ?? null;
}

function extensionTarget(configDir: string, entryFile: string, label: string): string {
  return resolveInside(configDir, entryFile, label);
}

/**
 * Refuse to enable an extension-backed feature when the project already uses
 * an extension with the same id. Two extensions with one id cannot load: the
 * first one wins and the feature file would silently do nothing.
 */
function assertNoExtensionConflict(
  loaded: any,
  text: string,
  feature: OptionalFeature,
  configDir: string,
  target: string,
): void {
  const extensionId = feature.extensionId;
  if (!extensionId) return;
  const names = new Set([extensionId, feature.name].map((name) => String(name).toLowerCase()));
  const sameName = (value: unknown) => names.has(String(value ?? '').toLowerCase());

  const declared = (loaded.project?.extensions ?? []).find(sameName);
  if (declared) {
    throw new FeatureError(
      `Project already declares extension ${JSON.stringify(String(declared))} in project.extensions. Remove it before enabling the ${feature.title} feature.`,
    );
  }

  const vendor = (loaded.vendor ?? []).find((entry: any) => sameName(entry.name));
  if (vendor) {
    throw new FeatureError(
      `Project already declares extension ${JSON.stringify(String(vendor.name))} in vendor. Remove it before enabling the ${feature.title} feature.`,
    );
  }

  const legacy = readTopLevelFeatureEntries(text).find(
    (entry) => sameName(entry.name) && resolveInside(configDir, String(entry.file ?? ''), 'feature file') !== target,
  );
  if (legacy) {
    throw new FeatureError(
      `Project already declares extension ${JSON.stringify(legacy.name)} in the old features list. Remove it before enabling the ${feature.title} feature.`,
    );
  }
}

/**
 * Enable an optional feature in a project.
 *
 * Core features record `fx.features.<name>` in the config. Extension-backed
 * features write their bundled source into the vendor directory and record
 * that project-relative file under `fx.features`.
 */
export function enableOptionalFeature(
  fs: ProjectFs,
  options: EnableOptionalFeatureOptions,
): EnableOptionalFeatureResult {
  const feature = getOptionalFeature(options.name);
  const context = resolveConfigContext(fs, options);
  const loaded = parseConfig(context.text);

  if (feature.core) {
    if (optionalFeatureEnabled(loaded, feature.name))
      return {
        feature,
        name: feature.name,
        file: null,
        path: null,
        changed: false,
        configChanged: false,
      };
    const own = readFeatureSetting(context.text, feature.name);
    const legacy = isPlainObject(loaded.raw?.fx) ? loaded.raw.fx[feature.name] : undefined;
    let value: unknown = true;
    if (isPlainObject(own)) value = { ...own, enabled: true };
    else if (isPlainObject(legacy)) value = { ...legacy, enabled: true };
    const next = setFeatureSetting(context.text, feature.name, value);
    const configChanged = writeConfigText(fs, context, next);
    return {
      feature,
      name: feature.name,
      file: null,
      path: null,
      changed: configChanged,
      configChanged,
    };
  }

  if (!feature.filename) throw new FeatureError(`${feature.title} has no bundled extension filename.`);
  const vendorDir = String(options.vendorDir ?? loaded.fx?.vendorDir ?? DEFAULT_VENDOR_DIR)
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const rawTarget = vendorDir ? `${vendorDir}/${feature.filename}` : feature.filename;
  const target = resolveInside(context.configDir, rawTarget, 'feature file');
  assertNoExtensionConflict(loaded, context.text, feature, context.configDir, target);
  if (fs.exists(target) && fs.isDirectory(target))
    throw new FeatureError(`Refusing to use feature file ${JSON.stringify(target)}: it is a directory`);
  const sourceBytes = encoder.encode(optionalFeatureSource(feature.name));
  const existing = fs.exists(target) ? fs.readBytes(target) : null;
  const changed = !existing || !bytesEqual(existing, sourceBytes);
  if (existing && changed && !options.force)
    throw new FeatureError(
      `${feature.title} is already installed at ${relativeProjectPath(
        context.configDir,
        target,
      )} with different contents. Update it or pass force to replace it.`,
    );
  if (changed) {
    fs.mkdir(dirname(target));
    fs.writeBytes(target, sourceBytes);
  }

  const file = relativeProjectPath(context.configDir, target);
  let next = context.text;
  if (readFeatureSetting(next, feature.name) !== file) next = setFeatureSetting(next, feature.name, file);
  // Enabling an older project moves its entry under fx.features.
  if (readTopLevelFeatureEntries(next).some((entry) => entry.name === feature.name))
    next = removeFeatureEntry(next, feature.name);
  const configChanged = writeConfigText(fs, context, next);
  return {
    feature,
    name: feature.name,
    file,
    path: target,
    changed,
    configChanged,
  };
}

/**
 * Disable an optional feature in a project.
 *
 * A bundled extension file is deleted only when its name and bytes match the
 * source that `enableOptionalFeature` writes. A hand-pointed or edited file is
 * user-owned and stays in place.
 */
export function disableOptionalFeature(
  fs: ProjectFs,
  options: DisableOptionalFeatureOptions,
): DisableOptionalFeatureResult {
  const feature = getOptionalFeature(options.name);
  const context = resolveConfigContext(fs, options);
  const loaded = parseConfig(context.text);

  if (feature.core) {
    if (!optionalFeatureEnabled(loaded, feature.name))
      return {
        feature,
        name: feature.name,
        file: null,
        path: null,
        changed: false,
        configChanged: false,
        fileRemoved: false,
        filePreserved: false,
        warning: null,
      };
    const own = readFeatureSetting(context.text, feature.name);
    const legacy = isPlainObject(loaded.raw?.fx) ? loaded.raw.fx[feature.name] : undefined;
    let value: unknown = false;
    if (isPlainObject(own)) value = { ...own, enabled: false };
    else if (isPlainObject(legacy)) value = { ...legacy, enabled: false };
    const next = setFeatureSetting(context.text, feature.name, value);
    const configChanged = writeConfigText(fs, context, next);
    return {
      feature,
      name: feature.name,
      file: null,
      path: null,
      changed: configChanged,
      configChanged,
      fileRemoved: false,
      filePreserved: false,
      warning: null,
    };
  }

  const entry = enabledExtensionEntry(context.text, feature.name);
  if (!entry) throw new FeatureError(`${feature.title} is not enabled.`);
  const target = extensionTarget(context.configDir, entry.file, 'feature file');
  const managedName = basename(target) === feature.filename;
  const fileExists = managedName && fs.exists(target) && !fs.isDirectory(target);
  let installedByFx = false;
  if (fileExists) {
    try {
      installedByFx = bytesEqual(fs.readBytes(target), encoder.encode(optionalFeatureSource(feature.name)));
    } catch {
      installedByFx = false;
    }
  }

  let next = removeFeatureSetting(context.text, feature.name);
  next = removeFeatureEntry(next, feature.name);
  const configChanged = writeConfigText(fs, context, next);
  if (installedByFx) fs.remove(target);
  return {
    feature,
    name: feature.name,
    file: entry.file,
    path: target,
    changed: configChanged || installedByFx,
    configChanged,
    fileRemoved: installedByFx,
    filePreserved: fileExists && !installedByFx,
    warning: null,
  };
}

/**
 * Replace an extension-backed feature's project copy with the bundled source.
 * Nothing changes unless this function runs (without `dryRun`).
 */
export function updateOptionalFeature(
  fs: ProjectFs,
  options: UpdateOptionalFeatureOptions,
): UpdateOptionalFeatureResult {
  const feature = getOptionalFeature(options.name);
  if (feature.core) throw new FeatureError(`${feature.title} is built into Fx, so there is no bundled file to update.`);
  const context = resolveConfigContext(fs, options);
  const entry = enabledExtensionEntry(context.text, feature.name);
  if (!entry) throw new FeatureError(`${feature.title} is not enabled.`);
  const target = extensionTarget(context.configDir, entry.file, 'feature file');
  const after = encoder.encode(optionalFeatureSource(feature.name));
  const before = fs.exists(target) && !fs.isDirectory(target) ? fs.readBytes(target) : new Uint8Array(0);
  const dryRun = Boolean(options.dryRun);
  if (bytesEqual(before, after))
    return {
      feature,
      name: feature.name,
      file: entry.file,
      path: target,
      changed: false,
      dryRun,
    };
  if (!dryRun) {
    fs.mkdir(dirname(target));
    fs.writeBytes(target, after);
  }
  return {
    feature,
    name: feature.name,
    file: entry.file,
    path: target,
    changed: true,
    dryRun,
  };
}

/**
 * Move legacy `fx.tests`, `fx.run`, `fx.partialSprites` and top-level
 * `features:` entries under `fx.features` in the virtual file set.
 *
 * A value already present under `fx.features` wins. A top-level entry whose
 * name is a core feature stays where it is and is reported in `conflicts`,
 * because moving its file path would change the meaning of the key.
 */
export function migrateOptionalFeatureConfig(
  fs: ProjectFs,
  options: MigrateOptionalFeatureConfigOptions = {},
): MigrateOptionalFeatureConfigResult {
  const context = resolveConfigContext(fs, options);
  const dryRun = Boolean(options.dryRun);
  if (!context.exists)
    return {
      migrated: [],
      conflicts: [],
      changed: false,
      dryRun,
      configPath: context.configPath,
    };

  const original = context.text;
  const loaded = parseConfig(original);
  const rawFx = isPlainObject(loaded.raw?.fx) ? loaded.raw.fx : {};
  const legacyEntries = readTopLevelFeatureEntries(original);
  const coreNames = new Set(coreFeatureNames());
  const migrated = new Set<string>();
  const moves: Record<string, unknown> = {};
  const removable: string[] = [];
  const conflicts: string[] = [];

  const legacyCoreKeys = coreFeatureNames().filter((name) => Object.hasOwn(rawFx, name));
  for (const name of legacyCoreKeys) {
    migrated.add(name);
    if (readFeatureSetting(original, name) === undefined) moves[name] = rawFx[name];
  }
  for (const entry of legacyEntries) {
    if (coreNames.has(entry.name)) {
      conflicts.push(entry.name);
      continue;
    }
    migrated.add(entry.name);
    removable.push(entry.name);
    if (readFeatureSetting(original, entry.name) === undefined) moves[entry.name] = entry.file;
  }

  if (Object.keys(moves).length === 0 && removable.length === 0 && legacyCoreKeys.length === 0)
    return {
      migrated: [],
      conflicts,
      changed: false,
      dryRun,
      configPath: context.configPath,
    };

  let next = original;
  for (const [name, value] of Object.entries(moves)) next = setFeatureSetting(next, name, value);
  for (const name of legacyCoreKeys) next = removeFxKey(next, name);
  if (removable.length > 0) {
    if (removable.length === legacyEntries.length) next = removeTopLevelKey(next, 'features');
    else for (const name of removable) next = removeFeatureEntry(next, name);
  }
  const changed = next !== original;
  if (changed) {
    parseConfig(next);
    if (!dryRun) fs.writeText(context.configPath, next);
  }
  return {
    migrated: [...migrated],
    conflicts,
    changed,
    dryRun,
    configPath: context.configPath,
  };
}
