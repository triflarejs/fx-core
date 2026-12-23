/**
 * Configuration validation and migration diagnostics.
 *
 * `parseConfig` normalizes the settings Fx understands; keys it does not
 * understand are ignored in several places (top-level and `project:`). This
 * module reports those keys with source positions and "did you mean" hints,
 * and points legacy keys at their current spelling. It is pure so editors can
 * run it on config text without a filesystem.
 */
import * as yaml from 'js-yaml';
import { configFilename } from './brand.js';
import {
  CONFIG_FX_KEYS,
  CONFIG_PROJECT_ALIASES,
  CONFIG_PROJECT_KEYS,
  CONFIG_TOP_LEVEL_ALIASES,
  CONFIG_TOP_LEVEL_KEYS,
  CONFIG_VENDOR_KEYS,
} from './config-schema.js';
import { OPTIONAL_FEATURES } from './feature-registry.js';

export interface ConfigDiagnostic {
  severity: 'warning' | 'error';
  code: string;
  ruleId: string;
  message: string;
  file: string;
  line: number;
  column: number;
  key?: string;
  suggestion?: string;
}

/** Convert a js-yaml exception into a located diagnostic. */
export function yamlErrorDiagnostic(error: unknown, file = configFilename()): ConfigDiagnostic {
  const mark = (error as { mark?: { line?: unknown; column?: unknown } } | null)?.mark;
  const line = Number.isInteger(mark?.line) && (mark?.line as number) >= 0 ? (mark?.line as number) + 1 : 1;
  const column = Number.isInteger(mark?.column) && (mark?.column as number) >= 0 ? (mark?.column as number) + 1 : 1;
  const reason = (error as { reason?: unknown; message?: unknown } | null)?.reason;
  const fallback = (error as { message?: unknown } | null)?.message ?? error ?? 'Invalid YAML';
  const message = String(reason || fallback);
  return {
    severity: 'error',
    code: 'FX000',
    ruleId: 'FX000',
    message: `Invalid YAML: ${message}`,
    file,
    line,
    column,
  };
}

/** Wrap a js-yaml exception as an Error with code, file, line and column. */
export function yamlConfigError(error: unknown, file = configFilename()): Error {
  const diagnostic = yamlErrorDiagnostic(error, file);
  const wrapped = new Error(diagnostic.message) as Error & {
    code: string;
    file: string;
    line: number;
    column: number;
  };
  wrapped.name = 'ConfigError';
  wrapped.code = diagnostic.code;
  wrapped.file = diagnostic.file;
  wrapped.line = diagnostic.line;
  wrapped.column = diagnostic.column;
  return wrapped;
}

/** Longest common edit distance we accept as a typo suggestion. */
function suggestionLimit(maxLength: number): number {
  return Math.max(2, Math.min(3, Math.floor(maxLength / 3)));
}

function editDistance(left: string, right: string): number {
  const a = [...left];
  const b = [...right];
  const previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i, ...Array(b.length).fill(0)];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (previous[j] as number) + 1,
        (current[j - 1] as number) + 1,
        (previous[j - 1] as number) + cost,
      );
    }
    for (let j = 0; j <= b.length; j++) previous[j] = current[j] as number;
  }
  return previous[b.length] as number;
}

/** Closest allowed key, or null when nothing is close enough. */
export function closestKey(input: string, candidates: Iterable<string>): string | null {
  const key = String(input);
  let best: string | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  const limit = suggestionLimit(key.length);
  for (const candidate of candidates) {
    if (candidate === key) continue;
    const distance = editDistance(key, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best != null && bestDistance <= Math.max(limit, suggestionLimit(best.length)) ? best : null;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/** Find a YAML key's 1-based position by walking indentation levels. */
function locateKey(text: string, path: string[]): { line: number; column: number } {
  const lines = text.split(/\r?\n/);
  let from = 0;
  let parentIndent = -1;
  let found = { line: 1, column: 1 };
  for (let depth = 0; depth < path.length; depth++) {
    const key = path[depth] as string;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^([ \\t]*)(?:"${escaped}"|'${escaped}'|${escaped})[ \\t]*:`);
    let matched = false;
    for (let index = from; index < lines.length; index++) {
      const line = lines[index] as string;
      const content = line.replace(/\r$/, '');
      const trimmed = content.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const indent = /^[ \t]*/.exec(content)?.[0].length ?? 0;
      if (indent <= parentIndent) break;
      const match = pattern.exec(content);
      if (match && (match[1] as string).length === indent) {
        found = { line: index + 1, column: indent + 1 };
        parentIndent = indent;
        from = index + 1;
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }
  return found;
}

function makeDiagnostic(
  text: string,
  file: string,
  path: string[],
  code: string,
  message: string,
  suggestion?: string,
): ConfigDiagnostic {
  const loc = locateKey(text, path);
  return {
    severity: code === 'FX712' ? 'error' : 'warning',
    code,
    ruleId: code,
    message,
    file,
    line: loc.line,
    column: loc.column,
    key: path[path.length - 1],
    ...(suggestion ? { suggestion } : {}),
  };
}

interface ValidateState {
  text: string;
  file: string;
  diagnostics: ConfigDiagnostic[];
}

function reportUnknown(
  state: ValidateState,
  path: string[],
  key: string,
  allowed: readonly string[],
  sectionLabel: string,
  aliases: Readonly<Record<string, string>> = {},
): void {
  const suggestion = aliases[key] ?? closestKey(key, [...allowed, ...Object.keys(aliases)]);
  const targetPath = aliases[key] ?? suggestion;
  const hint = targetPath ? ` Did you mean "${targetPath}"?` : '';
  state.diagnostics.push(
    makeDiagnostic(
      state.text,
      state.file,
      [...path, key],
      'FX710',
      `Unknown ${sectionLabel} key "${key}".${hint}`,
      targetPath ?? undefined,
    ),
  );
}

function validateProject(state: ValidateState, raw: Record<string, any>): void {
  for (const key of Object.keys(raw)) {
    if (CONFIG_PROJECT_KEYS.includes(key)) {
      const alias = CONFIG_PROJECT_ALIASES[key];
      if (alias) {
        state.diagnostics.push(
          makeDiagnostic(
            state.text,
            state.file,
            ['project', key],
            'FX711',
            `"project.${key}" is an old spelling. Use "project.${alias}" instead.`,
            alias,
          ),
        );
      }
      continue;
    }
    reportUnknown(state, ['project'], key, CONFIG_PROJECT_KEYS, 'project', CONFIG_PROJECT_ALIASES);
  }
}

function validateFeatures(state: ValidateState, raw: Record<string, any>): void {
  for (const [name, value] of Object.entries(raw)) {
    if (Object.hasOwn(OPTIONAL_FEATURES, name)) continue;
    // Unknown feature names are valid only when they name a file to load.
    const file =
      typeof value === 'string' ? value : isPlainObject(value) && typeof value.file === 'string' ? value.file : null;
    if (file && file.trim() !== '') continue;
    const suggestion = closestKey(name, Object.keys(OPTIONAL_FEATURES));
    const hint = suggestion
      ? ` Did you mean "${suggestion}"?`
      : ' Give a file path to load a project-local extension, for example `myFeature: "extensions/my-feature.js"`.';
    state.diagnostics.push(
      makeDiagnostic(
        state.text,
        state.file,
        ['fx', 'features', name],
        'FX710',
        `Feature "${name}" is not registered and has no file path.${hint}`,
        suggestion ?? undefined,
      ),
    );
  }
}

function validateVendor(state: ValidateState, raw: Record<string, any>): void {
  for (const [name, entry] of Object.entries(raw)) {
    if (!isPlainObject(entry)) continue;
    for (const key of Object.keys(entry)) {
      if (CONFIG_VENDOR_KEYS.includes(key)) continue;
      reportUnknown(state, ['vendor', name], key, CONFIG_VENDOR_KEYS, `vendor.${name}`);
    }
  }
}

function validateLibraries(state: ValidateState, raw: unknown): void {
  if (raw == null) return;
  if (Array.isArray(raw)) {
    raw.forEach((entry, index) => {
      if (typeof entry !== 'string' || entry.trim() === '')
        state.diagnostics.push(
          makeDiagnostic(
            state.text,
            state.file,
            ['fx', 'libraries', String(index)],
            'FX712',
            `fx.libraries[${index}] must be a library name or directory path.`,
          ),
        );
    });
    return;
  }
  if (isPlainObject(raw)) {
    for (const [name, value] of Object.entries(raw)) {
      if (typeof value !== 'string' || value.trim() === '')
        state.diagnostics.push(
          makeDiagnostic(
            state.text,
            state.file,
            ['fx', 'libraries', name],
            'FX712',
            `fx.libraries.${name} must be a library name or directory path.`,
          ),
        );
    }
    return;
  }
  state.diagnostics.push(
    makeDiagnostic(
      state.text,
      state.file,
      ['fx', 'libraries'],
      'FX712',
      'fx.libraries must be a list of names/paths or a mapping of name to name/path.',
    ),
  );
}

function validateRaw(state: ValidateState, root: Record<string, any>): void {
  for (const key of Object.keys(root)) {
    if (CONFIG_TOP_LEVEL_KEYS.includes(key)) continue;
    if (Object.hasOwn(CONFIG_TOP_LEVEL_ALIASES, key)) {
      const target = CONFIG_TOP_LEVEL_ALIASES[key] as string;
      state.diagnostics.push(
        makeDiagnostic(
          state.text,
          state.file,
          [key],
          'FX711',
          `Top-level "${key}" is ignored. Move it to "${target}".`,
          target,
        ),
      );
      continue;
    }
    reportUnknown(state, [], key, CONFIG_TOP_LEVEL_KEYS, 'config', CONFIG_TOP_LEVEL_ALIASES);
  }

  if (isPlainObject(root.project)) validateProject(state, root.project);

  if (isPlainObject(root.vendor)) validateVendor(state, root.vendor);

  if (root.fx != null) {
    if (!isPlainObject(root.fx)) return;
    const fx = root.fx;
    for (const key of Object.keys(fx)) {
      if (CONFIG_FX_KEYS.includes(key)) continue;
      reportUnknown(state, ['fx'], key, CONFIG_FX_KEYS, 'fx');
    }
    if (isPlainObject(fx.features)) validateFeatures(state, fx.features);
    validateLibraries(state, fx.libraries);
  }
}

/**
 * Validate raw YAML config text and return diagnostics. Invalid YAML yields
 * one FX000 error diagnostic with its 1-based line and column.
 */
export function validateConfigText(text: string, options: { file?: string } = {}): ConfigDiagnostic[] {
  const file = options.file ?? configFilename();
  let parsed: unknown;
  try {
    parsed = yaml.load(text);
  } catch (error) {
    return [yamlErrorDiagnostic(error, file)];
  }
  if (!isPlainObject(parsed)) return [];
  const state: ValidateState = { text: String(text), file, diagnostics: [] };
  validateRaw(state, parsed);
  return state.diagnostics;
}

/** Validate an already-parsed YAML mapping. */
export function validateConfigObject(raw: unknown, options: { file?: string; text?: string } = {}): ConfigDiagnostic[] {
  if (!isPlainObject(raw)) return [];
  const state: ValidateState = {
    text: options.text ?? '',
    file: options.file ?? configFilename(),
    diagnostics: [],
  };
  validateRaw(state, raw);
  return state.diagnostics;
}

/** Format one validation diagnostic as a single line. */
export function formatConfigDiagnostic(diagnostic: ConfigDiagnostic): string {
  const where = diagnostic.file ? `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}` : '';
  return `${where ? `${where}: ` : ''}${diagnostic.message}`;
}
