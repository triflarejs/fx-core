/**
 * Core extension resolution.
 *
 * Resolves configured extensions from the project file set, data URIs, built-in
 * VM ids, or an allowed fetch callback. It checks `fx.lock`, inspects custom
 * sources, synthesizes catalog entries, selects sandbox modes and embeds local
 * sources as data URIs.
 */
import type { ProjectFs } from './fs.js';
import { isBuiltinExtension } from './builtin-extensions.js';
import {
  detectExtensionCapabilities,
  extensionDataUri,
  inspectExtension,
  readExtensionDataUri,
  type DetectedExtensionCapabilities,
} from './extensions.js';
import { lockEntryFor, readLock } from './extension-lock.js';
import { DEFAULT_EXTENSION_URLS, rewriteExtensionUrl } from './extension-urls.js';
import { DEFAULT_VENDOR_DIR, type SecuritySettings } from './config.js';
import { isAbsolutePath, relativePath, resolvePath } from './paths.js';
import { sha256 } from './sha256.js';

export type ExtensionDiagnostic = {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
};

export interface ResolvedExtension {
  id: string;
  name: string;
  label: string;
  builtin: boolean;
  source?: string;
  bytes?: Uint8Array;
  sourceHash?: string;
  file?: string;
  url?: string;
  dataUri?: string;
  remote: boolean;
  requiresUnsandboxed: boolean;
  trusted: boolean;
  sandboxMode: 'builtin' | 'worker' | 'iframe' | 'unsandboxed';
  catalog: Record<string, any>;
  blocks: any[];
  infos: any[];
  capabilities: DetectedExtensionCapabilities;
}

export interface ResolveExtensionsOptions {
  fs: ProjectFs;
  configDir: string;
  loaded: any;
  security: SecuritySettings;
  trustedExtensions?: string[];
  fetchImpl?: typeof fetch;
}

export interface ResolvedExtensions {
  catalog: Record<string, any>;
  extensionUrls: Record<string, string>;
  extensionIds: string[];
  extensions: ResolvedExtension[];
  warnings: string[];
  diagnostics: ExtensionDiagnostic[];
  unsandboxed: string[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('extension data must be bytes or text');
}

function sourceNeedsDom(source: string): boolean {
  return /\b(document|window|HTMLElement|navigator|customElements)\b/.test(source);
}

function vendorFileStem(name: string): string {
  return (
    String(name)
      .replace(/\.js$/i, '')
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[.-]+|[.-]+$/g, '') || 'extension'
  );
}

function vendorDirOf(loaded: any): string {
  return String(loaded?.vendorDir || loaded?.fx?.vendorDir || DEFAULT_VENDOR_DIR);
}

function configuredFileName(name: string, lockEntry: any, loaded: any): string {
  if (lockEntry?.file) return String(lockEntry.file);
  return `${vendorDirOf(loaded)}/${vendorFileStem(name)}.js`;
}

function trustList(values: unknown): Set<string> {
  return new Set(
    (Array.isArray(values) ? values : values == null ? [] : [values])
      .filter((value) => value != null && value !== '')
      .map(String),
  );
}

interface Candidate {
  name: string;
  label: string;
  kind: 'vendor' | 'file' | 'builtin';
  entry?: any;
  source?: string;
  local?: boolean;
  data?: boolean;
  remote?: boolean;
  unsandboxed?: boolean;
  sandbox?: string;
}

function candidateFromVendor(entry: any): Candidate {
  return {
    name: String(entry.name),
    label: String(entry.source ?? entry.name),
    kind: 'vendor',
    entry,
    source: entry.source == null ? undefined : String(entry.source),
    local: Boolean(entry.local),
    data: Boolean(entry.data),
    remote: Boolean(entry.remote),
    unsandboxed: Boolean(entry.unsandboxed),
    sandbox: typeof entry.sandbox === 'string' ? entry.sandbox : undefined,
  };
}

async function resolveOne(
  candidate: Candidate,
  context: Omit<ResolveExtensionsOptions, 'trustedExtensions'> & {
    lock: ReturnType<typeof readLock>;
    declaredUnsandboxed: Set<string>;
    trustedExtensions: Set<string>;
  },
  result: ResolvedExtensions,
  seenIds: Set<string>,
): Promise<void> {
  const { fs, configDir, security, loaded, lock, declaredUnsandboxed, trustedExtensions } = context;

  if (candidate.kind === 'builtin' || isBuiltinExtension(candidate.name)) {
    if (seenIds.has(candidate.name)) return;
    seenIds.add(candidate.name);
    result.extensionIds.push(candidate.name);
    result.extensions.push({
      id: candidate.name,
      name: candidate.name,
      label: candidate.name,
      builtin: true,
      remote: false,
      requiresUnsandboxed: false,
      trusted: false,
      sandboxMode: 'builtin',
      catalog: {},
      blocks: [],
      infos: [],
      capabilities: detectExtensionCapabilities(''),
    });
    return;
  }

  let source: string;
  let bytes: Uint8Array;
  let file: string | undefined;
  let remote = false;
  let resolvedUrl: string | undefined;
  const lockEntryInfo = lockEntryFor(lock, [
    candidate.name,
    candidate.entry?.source,
    candidate.label,
    candidate.source,
  ]);
  const lockEntry = lockEntryInfo?.entry ?? null;
  const lockName = lockEntryInfo?.name ?? candidate.name;

  const readVirtualFile = (
    value: string,
    base = configDir,
  ): {
    file: string;
    bytes: Uint8Array;
  } => {
    const target = isAbsolutePath(value) ? value : resolvePath(base, value);
    const relative = relativePath('/', target);
    if (relative.startsWith('../') || relative === '..')
      throw new Error(`Extension path escapes the project root: ${value}`);
    if (!fs.exists(target)) throw new Error(`Extension file does not exist: ${value}`);
    const raw = fs.readBytes(target);
    return { file: target, bytes: toBytes(raw) };
  };

  if (candidate.kind === 'vendor' && candidate.local) {
    const read = readVirtualFile(candidate.source as string);
    file = read.file;
    bytes = read.bytes;
    source = decoder.decode(bytes).replace(/^\uFEFF/, '');
  } else if (candidate.kind === 'vendor' && candidate.data) {
    const text = readExtensionDataUri(candidate.source as string);
    if (text == null) throw new Error('unsupported data URI; expected base64 or percent-encoded JavaScript');
    source = text;
    bytes = encoder.encode(text);
  } else if (candidate.kind === 'vendor' && candidate.remote) {
    // A vendored remote extension uses its local copy when present.
    const localFile = configuredFileName(candidate.name, lockEntry, loaded);
    const absolute = resolvePath(configDir, localFile);
    if (fs.exists(absolute) && !fs.isDirectory(absolute)) {
      file = absolute;
      bytes = toBytes(fs.readBytes(absolute));
      source = decoder.decode(bytes).replace(/^\uFEFF/, '');
    } else {
      if (!security.network)
        throw new Error(
          `Network access is disabled: extension ${JSON.stringify(candidate.name)} must be in the project file set or embedded as a data URI`,
        );
      const value = candidate.source as string;
      const rewritten = rewriteExtensionUrl(value);
      if (rewritten.deprecated)
        result.warnings.push(
          'Extensions using penguinmod.site are deprecated, please swap them over to use penguinmod.com instead.',
        );
      const fetchFn = context.fetchImpl ?? globalThis.fetch;
      if (typeof fetchFn !== 'function') throw new Error(`No fetch function is available for ${value}`);
      const response = await fetchFn(rewritten.url);
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      bytes = toBytes(
        typeof response.arrayBuffer === 'function' ? await response.arrayBuffer() : await response.text(),
      );
      source = decoder.decode(bytes).replace(/^\uFEFF/, '');
      remote = true;
      resolvedUrl = rewritten.url;
    }
  } else {
    const value = candidate.source ?? candidate.name;
    if (/^data:/i.test(value)) {
      const text = readExtensionDataUri(value);
      if (text == null) throw new Error('unsupported data URI; expected base64 or percent-encoded JavaScript');
      source = text;
      bytes = encoder.encode(text);
    } else if (/^https?:\/\//i.test(value)) {
      if (!security.network)
        throw new Error(`Network access is disabled: cannot load extension ${JSON.stringify(value)}`);
      const rewritten = rewriteExtensionUrl(value);
      if (rewritten.deprecated)
        result.warnings.push(
          'Extensions using penguinmod.site are deprecated, please swap them over to use penguinmod.com instead.',
        );
      const fetchFn = context.fetchImpl ?? globalThis.fetch;
      if (typeof fetchFn !== 'function') throw new Error(`No fetch function is available for ${value}`);
      const response = await fetchFn(rewritten.url);
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      bytes = toBytes(
        typeof response.arrayBuffer === 'function' ? await response.arrayBuffer() : await response.text(),
      );
      source = decoder.decode(bytes).replace(/^\uFEFF/, '');
      remote = true;
      resolvedUrl = rewritten.url;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !isAbsolutePath(value)) {
      if (/^file:/i.test(value)) {
        throw new Error('file: extension URLs cannot be read by the core; add the source to the project file set');
      }
      throw new Error(`Invalid extension URL: ${value}`);
    } else {
      const read = readVirtualFile(value);
      file = read.file;
      bytes = read.bytes;
      source = decoder.decode(bytes).replace(/^\uFEFF/, '');
    }
  }

  if (lockEntry) {
    const actual = sha256(bytes);
    if (lockEntry.sha256 && lockEntry.sha256 !== actual) {
      throw new Error(
        `extension "${lockName}" does not match ${lock.path.replace(/^\/+/, '')}: expected ${String(lockEntry.sha256).slice(0, 12)}…, found ${actual.slice(0, 12)}…`,
      );
    }
    if (
      lockEntry.source &&
      candidate.source &&
      String(lockEntry.source) !== String(candidate.source) &&
      !candidate.local
    ) {
      throw new Error(
        `extension "${lockName}" source does not match ${lock.path.replace(/^\/+/, '')}: expected ${JSON.stringify(lockEntry.source)}, found ${JSON.stringify(candidate.source)}`,
      );
    }
  } else if (candidate.kind === 'vendor') {
    result.warnings.push(`extension "${candidate.name}" has no entry in fx.lock`);
  }

  // PenguinMod no longer loads extensions from remote URLs in project.json,
  // especially unsandboxed ones. Always embed the resolved source as a data
  // URI so the archive or project JSON is self-contained.
  const dataUri = extensionDataUri(source);

  const inspected = await inspectExtension({ text: source }, { path: file ?? resolvedUrl ?? candidate.label });
  if (inspected.infos.length === 0)
    result.warnings.push(`extension ${candidate.label} did not call Scratch.extensions.register()`);
  result.warnings.push(...inspected.warnings);

  const ids = inspected.infos.length ? inspected.infos.map((info: any) => String(info.id)) : [candidate.name];

  const requiresUnsandboxed = Boolean(inspected.requiresUnsandboxed);
  let trusted = false;
  for (const id of ids) {
    const candidates = [id, candidate.name, candidate.label, candidate.source, resolvedUrl].filter(Boolean).map(String);
    const callTrusted = candidates.some((item) => trustedExtensions.has(item));
    const projectTrusted = candidates.some((item) => declaredUnsandboxed.has(item));
    const allowed = callTrusted || (projectTrusted && security.extensions === 'unsandboxed');
    if (allowed) trusted = true;
    if (requiresUnsandboxed && !allowed) {
      throw new Error(
        `extension "${id}" requires unsandboxed mode; allow it with project.unsandboxed and fx.security.extensions: unsandboxed, or pass it in trustedExtensions`,
      );
    }
  }

  const sandboxMode = trusted
    ? 'unsandboxed'
    : candidate.sandbox === 'iframe' || sourceNeedsDom(source)
      ? 'iframe'
      : 'worker';

  const skippedIds: string[] = [];
  let addedId = false;
  for (const id of ids) {
    if (seenIds.has(id)) {
      skippedIds.push(id);
      continue;
    }
    addedId = true;
    seenIds.add(id);
    result.extensionIds.push(id);
    result.extensionUrls[id] = dataUri;
    if (requiresUnsandboxed) result.unsandboxed.push(id);
    const extensionCatalog = inspected.catalog;
    Object.assign(result.catalog, extensionCatalog);
    result.extensions.push({
      id,
      name: candidate.name,
      label: candidate.label,
      builtin: false,
      source,
      bytes,
      sourceHash: inspected.sourceHash ?? sha256(bytes),
      file,
      url: resolvedUrl,
      dataUri,
      remote,
      requiresUnsandboxed,
      trusted,
      sandboxMode,
      catalog: extensionCatalog,
      blocks: inspected.blocks,
      infos: inspected.infos,
      capabilities: inspected.capabilities ?? detectExtensionCapabilities(source),
    });
  }

  if (skippedIds.length > 0 && !addedId) {
    result.warnings.push(
      `extension ${JSON.stringify(candidate.label)} was skipped because extension ${JSON.stringify(skippedIds[0])} is already loaded`,
    );
  }
}

export async function resolveProjectExtensions(options: ResolveExtensionsOptions): Promise<ResolvedExtensions> {
  const result: ResolvedExtensions = {
    catalog: {},
    extensionUrls: {},
    extensionIds: [],
    extensions: [],
    warnings: [],
    diagnostics: [],
    unsandboxed: [],
  };
  const context = {
    ...options,
    lock: readLock(options.fs, options.configDir),
    declaredUnsandboxed: trustList(options.loaded?.project?.unsandboxed),
    trustedExtensions: trustList(options.trustedExtensions),
  };
  const seenIds = new Set<string>();
  const vendorNames = new Set<string>();

  for (const entry of options.loaded?.vendor ?? []) {
    vendorNames.add(String(entry.name));
    const candidate = candidateFromVendor(entry);
    try {
      await resolveOne(candidate, context, result, seenIds);
    } catch (error: any) {
      result.diagnostics.push({
        severity: 'error',
        code: 'FX708',
        message: error?.message ?? String(error),
      });
      throw error;
    }
  }

  for (const entry of options.loaded?.features ?? []) {
    const candidate: Candidate = {
      name: String(entry.name),
      label: String(entry.file),
      kind: 'file',
      source: String(entry.file),
    };
    try {
      await resolveOne(candidate, context, result, seenIds);
    } catch (error: any) {
      result.diagnostics.push({
        severity: 'error',
        code: 'FX708',
        message: error?.message ?? String(error),
      });
      throw error;
    }
  }

  for (const raw of options.loaded?.project?.extensions ?? []) {
    const value = String(raw);
    if (seenIds.has(value) || vendorNames.has(value) || isBuiltinExtension(value)) {
      if (isBuiltinExtension(value)) {
        const candidate: Candidate = {
          name: value,
          label: value,
          kind: 'builtin',
        };
        await resolveOne(candidate, context, result, seenIds);
      }
      continue;
    }
    const candidate: Candidate = {
      name: value,
      label: value,
      kind: 'file',
      source: DEFAULT_EXTENSION_URLS[value] ?? value,
    };
    try {
      await resolveOne(candidate, context, result, seenIds);
    } catch (error: any) {
      result.diagnostics.push({
        severity: 'error',
        code: 'FX708',
        message: error?.message ?? String(error),
      });
      throw error;
    }
  }

  // Report matching diagnostics instead of a single thrown error for callers
  // that want a full check.
  return result;
}
