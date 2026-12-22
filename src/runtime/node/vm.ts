/**
 * Node headless VM loader.
 *
 * The PenguinMod VM bundle is loaded lazily from the package's `vendor`
 * directory. Project extensions come from pre-resolved core data. Sandboxed
 * extensions execute in a separate Node vm context without `process`, `require`
 * or host globals; trusted extensions run in the child process normally.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vmModule from 'node:vm';
import { decodeBase64, encodeBase64Bytes } from '../../base64.js';
import { md5hex } from '../../sb3.js';
import { rewriteExtensionUrl } from '../../extension-urls.js';
import {
  BlockType,
  ArgumentType,
  ArgumentAlignment,
  BlockShape,
  NotchShape,
  TargetType,
  Cast as FxCast,
  Color as FxColor,
  shimSource,
} from '../../extensions.js';
import type { ProjectLoaderOptions, VmProject } from '../types.js';

const AssetType = {
  ImageVector: { name: 'ImageVector', runtimeFormat: 'svg' },
  ImageBitmap: { name: 'ImageBitmap', runtimeFormat: 'png' },
  Sound: { name: 'Sound', runtimeFormat: 'wav' },
};

const DataFormat = {
  SVG: 'svg',
  PNG: 'png',
  JPG: 'jpg',
  BMP: 'bmp',
  GIF: 'gif',
  WAV: 'wav',
  MP3: 'mp3',
  OGG: 'ogg',
  FLAC: 'flac',
};

let bundleSource: string | null = null;
let bundleFile: string | null = null;

/** Supply the VM bundle as source text, or clear it with null. */
export function setVmBundleSource(source: string | Uint8Array | null): void {
  if (source == null) {
    bundleSource = null;
    return;
  }
  bundleSource = typeof source === 'string' ? source : new TextDecoder().decode(source);
}

/** Set the VM bundle path or the base path for an in-memory bundle. */
export function setVmBundlePath(filePath: string | null): void {
  bundleFile = filePath ?? null;
}

function bundlePath(): string {
  if (bundleFile !== null) return bundleFile;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../vendor/pm-vm-dist/dist/scratch-vm.js'),
    path.resolve(here, '../../../../vendor/pm-vm-dist/dist/scratch-vm.js'),
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  throw new Error('The bundled PenguinMod VM is missing from this installation.');
}

function loadBundleFromSource(source: string, filename: string): any {
  const module = { exports: {} };
  const requireFrom = createRequire(filename);
  const wrapper = `(function (module, exports, require, __filename, __dirname) {\n${source}\n})`;
  const factory = vmModule.runInThisContext(wrapper, { filename });
  factory(module, module.exports, requireFrom, filename, path.dirname(filename));
  return module.exports;
}

let modules: any = null;
const blobSources = new Map<string, string>();
const blobObjects = new Map<string, any>();
const blobSourceUrls = new Map<string, string>();
let activeOptions: ProjectLoaderOptions = {};
let activeSecurity = { network: false, filesystem: false };
let activeVm: any = null;

/**
 * Tag blobs that come from trusted extension URLs with their source URL.
 * The VM turns every extension source into a blob before it creates a script
 * tag, so the original `data:` or remote URL is otherwise lost. Install this
 * before a test's network guard can replace `globalThis.fetch`.
 */
function installFetchTagging(): void {
  const global = globalThis as any;
  if (typeof global.fetch !== 'function' || global.fetch.__fxHeadless) return;
  const originalFetch = global.fetch.bind(global);
  const taggedFetch = async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url ?? '');
    const response = await originalFetch(input, init);
    const trusted = (activeOptions.trustedExtensionUrls ?? []).map(String);
    if (!url || !trusted.includes(url) || typeof response?.blob !== 'function') return response;
    return new Proxy(response, {
      get(target, prop) {
        if (prop === 'blob') {
          return async () => {
            const blob = await target.blob();
            try {
              Object.defineProperty(blob, '__fxExtensionUrl', {
                value: url,
                configurable: true,
              });
            } catch {
              // A read-only blob still loads, but loses the trust marker.
            }
            return blob;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  (taggedFetch as any).__fxHeadless = true;
  global.fetch = taggedFetch;
}

installFetchTagging();

/** Decode a data: URL used for a trusted extension source. */
function dataUriSource(url: string): string | null {
  const match = /^data:([^,]*),(.*)$/s.exec(url);
  if (!match) return null;
  try {
    const meta = match[1] as string;
    const payload = match[2] as string;
    if (/;base64/i.test(meta)) return decodeBase64(payload);
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

function installGlobals(): void {
  const global = globalThis as any;
  global.location ||= {
    search: '',
    href: 'http://localhost/',
    origin: 'http://localhost',
    protocol: 'http:',
    host: 'localhost',
    hostname: 'localhost',
    pathname: '/',
    hash: '',
  };
  global.window ||= global;
  global.self ||= global;
  global.DOMParser ||= class {
    parseFromString() {
      const empty = () => [];
      return {
        querySelectorAll: empty,
        getElementsByTagName: empty,
        querySelector: () => null,
      };
    }
  };
  global.FileReader ||= class {
    readAsText(blob: any) {
      Promise.resolve(blob.text()).then(
        (result: string) => (this as any).onload?.({ target: { result } }),
        (error: any) => (this as any).onerror?.(error),
      );
    }
  };
  // Built-ins such as jwKylomask create an Audio player at module scope.
  global.Audio ||= class {
    src = '';
    currentTime = 0;
    duration = 0;
    volume = 1;
    loop = false;
    muted = false;
    paused = true;
    constructor(src?: string) {
      this.src = src == null ? '' : String(src);
    }
    play() {
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
    load() {}
    addEventListener() {}
    removeEventListener() {}
  };

  if (!global.URL.createObjectURL?.__fxHeadless) {
    const original = global.URL.createObjectURL?.bind(global.URL);
    const createObjectURL = (blob: any) => {
      const url = original?.(blob) ?? `blob:fx-${Math.random().toString(36).slice(2)}`;
      blobObjects.set(url, blob);
      const sourceUrl = blob?.__fxExtensionUrl;
      if (sourceUrl) blobSourceUrls.set(url, String(sourceUrl));
      Promise.resolve()
        .then(() => blob.text())
        .then(
          (source: string) => blobSources.set(url, source),
          () => {},
        );
      return url;
    };
    (createObjectURL as any).__fxHeadless = true;
    global.URL.createObjectURL = createObjectURL;
    if (!global.URL.revokeObjectURL) {
      global.URL.revokeObjectURL = (url: string) => {
        blobSources.delete(url);
        blobObjects.delete(url);
        blobSourceUrls.delete(url);
      };
    }
  }

  installFetchTagging();

  const runScript = (node: any) => {
    const url = String(node.src);
    const trusted = (activeOptions.trustedExtensionUrls ?? []).map(String);
    const sourceUrl = blobSourceUrls.get(url);
    let trustedByUrl = trusted.includes(url) || (sourceUrl != null && trusted.includes(sourceUrl));
    const execute = (source: string) => {
      // Fall back to matching trusted data: URLs by their source text. This
      // keeps trust working if a host replaces fetch after this module loads.
      if (!trustedByUrl) {
        for (const candidate of trusted) {
          const text = dataUriSource(candidate);
          if (text != null && text === source) {
            trustedByUrl = true;
            break;
          }
        }
      }
      // Trusted sources run in the child process with full project access.
      if (trustedByUrl) {
        try {
          vmModule.runInThisContext(source, { filename: url });
          node.onload?.();
        } catch (error) {
          node.onerror?.(error);
        }
        return;
      }
      // Sandboxed sources run in a fresh context. The bootstrap creates all
      // Scratch and DOM stand-ins inside the context, then drops the bridge
      // object. No host object prototypes remain reachable from extension code.
      try {
        const withBridge = createExtensionContext(activeSecurity, url);
        new vmModule.Script(source, { filename: url }).runInContext(withBridge.context, { timeout: 5000 });
        node.onload?.();
      } catch (error) {
        node.onerror?.(error);
      }
    };
    const source = blobSources.get(url);
    if (source != null) {
      execute(source);
      return;
    }
    const blob = blobObjects.get(url);
    if (!blob) {
      node.onerror?.(new Error(`Cannot read extension script ${node.src}`));
      return;
    }
    Promise.resolve(blob.text()).then(
      (text: string) => {
        blobSources.set(url, text);
        execute(text);
      },
      (error: unknown) => node.onerror?.(error),
    );
  };

  global.document ||= {
    createElement: (tagName: string) => ({
      tagName: String(tagName).toUpperCase(),
      style: {},
      getContext: () => null,
      appendChild() {},
      setAttribute() {},
      addEventListener() {},
      remove() {},
      click() {},
    }),
    body: {
      appendChild(node: any) {
        if (node?.tagName === 'SCRIPT') runScript(node);
        else if (node?.tagName === 'A') node.onclick?.();
      },
    },
    querySelector: () => null,
    addEventListener() {},
  };
}

/**
 * Create a restricted context for a sandboxed extension script.
 *
 * The bootstrap script builds the Scratch API and browser stand-ins with
 * context-native objects. A temporary bridge is deleted before the extension
 * runs, so extension code cannot reach host prototypes, Node APIs, the VM, or
 * network access outside the security setting.
 */
/** Convert a host target to plain JSON data for sandboxed extensions. */
function targetSnapshot(target: any): any {
  if (!target) return null;
  const sprite = target.sprite ?? {};
  const itemList = (items: any) =>
    Array.isArray(items)
      ? items.map((item: any) => ({
          name: item?.name == null ? '' : String(item.name),
          assetId: item?.assetId == null ? null : String(item.assetId),
          dataFormat: item?.dataFormat == null ? null : String(item.dataFormat),
          md5: item?.md5 == null ? null : String(item.md5),
          rotationCenterX: Number(item?.rotationCenterX) || 0,
          rotationCenterY: Number(item?.rotationCenterY) || 0,
          bitmapResolution: Number(item?.bitmapResolution) || 1,
        }))
      : [];
  const liteTarget = (other: any) => ({
    id: String(other?.id ?? ''),
    name: typeof other?.getName === 'function' ? String(other.getName()) : String(other?.name ?? ''),
    isStage: Boolean(other?.isStage),
    isOriginal: Boolean(other?.isOriginal),
    sprite: { name: String(other?.sprite?.name ?? '') },
  });
  const variables: Record<string, any> = {};
  for (const [id, variable] of Object.entries(target.variables ?? {})) {
    const value = (variable as any)?.value;
    variables[id] =
      value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
        ? value
        : null;
  }
  return {
    id: String(target.id ?? ''),
    name: typeof target.getName === 'function' ? String(target.getName()) : String(target.name ?? ''),
    isStage: Boolean(target.isStage),
    isOriginal: Boolean(target.isOriginal),
    x: Number(target.x) || 0,
    y: Number(target.y) || 0,
    direction: Number(target.direction) || 0,
    size: Number(target.size) || 0,
    visible: Boolean(target.visible),
    currentCostume: Number(target.currentCostume) || 0,
    variables,
    sprite: {
      name: String(sprite.name ?? ''),
      costumes: itemList(sprite.costumes),
      sounds: itemList(sprite.sounds),
      clones: Array.isArray(sprite.clones) ? sprite.clones.map(liteTarget) : [],
    },
  };
}

/** Keep only JSON-safe host values for sandboxed extension arguments. */
function safeHostValue(value: any, depth = 0): any {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type === 'undefined' || type === 'function' || type === 'symbol' || type === 'bigint') return undefined;
  if (depth > 4) return undefined;
  if (Array.isArray(value)) return value.map((item) => safeHostValue(item, depth + 1));
  if (type === 'object') {
    const result: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      const item = safeHostValue(value[key], depth + 1);
      if (item !== undefined) result[key] = item;
    }
    return result;
  }
  return undefined;
}

function decodeContextValue(value: any): any {
  if (!value || typeof value !== 'object') return value;
  if (value.t === 'undefined') return undefined;
  if (value.t === 'string') return String(value.v ?? '');
  return value.v;
}

function createExtensionContext(security: { network: boolean; filesystem: boolean }, url: string): { context: any } {
  const constants = JSON.stringify({
    BlockType,
    ArgumentType,
    ArgumentAlignment,
    BlockShape,
    NotchShape,
    TargetType,
  });
  const castSource = shimSource(FxCast);
  const colorSource = shimSource(FxColor);
  let dispatchFn: any = null;
  const pendingPromises = new Map<number, { resolve: (value: any) => void; reject: (error: any) => void }>();
  const objectIds = new WeakMap<object, number>();
  let nextObjectId = 1;
  const idFor = (object: any): number | null => {
    if (!object || (typeof object !== 'object' && typeof object !== 'function')) return null;
    let id = objectIds.get(object);
    if (id == null) {
      id = nextObjectId++;
      objectIds.set(object, id);
    }
    return id;
  };
  const sanitizeUtil = (util: any) => ({
    threadId: util?.thread ? idFor(util.thread) : null,
    stackFrameId: util?.stackFrame ? idFor(util.stackFrame) : null,
    target: targetSnapshot(util?.target ?? util?.thread?.target ?? null),
  });
  const callContext = (dispatchId: number, methodName: string, callArgs: any[]): any => {
    if (!dispatchFn) throw new Error('Extension sandbox is not initialized');
    const blockCall =
      callArgs.length >= 3 || (callArgs.length >= 2 && callArgs[1] != null && typeof callArgs[1] === 'object');
    let argsJson: string;
    let utilJson = 'null';
    if (blockCall) {
      const args = safeHostValue(callArgs[0]);
      try {
        argsJson = JSON.stringify([args === undefined ? {} : args]);
      } catch {
        argsJson = '[{}]';
      }
      try {
        utilJson = JSON.stringify(sanitizeUtil(callArgs[1]));
      } catch {
        utilJson = 'null';
      }
    } else {
      try {
        argsJson = JSON.stringify(callArgs.map((value) => safeHostValue(value)));
      } catch {
        argsJson = '[]';
      }
    }
    const raw = dispatchFn(dispatchId, methodName, argsJson, utilJson);
    if (typeof raw !== 'string') throw new Error('Extension sandbox returned an invalid result');
    let result: any;
    try {
      result = JSON.parse(raw);
    } catch {
      throw new Error('Extension sandbox returned an invalid result');
    }
    if (!result || typeof result !== 'object') throw new Error('Extension sandbox returned an invalid result');
    if (!result.ok) {
      const error = new Error(String(result.error || 'Extension block failed'));
      if (result.name) error.name = String(result.name);
      throw error;
    }
    if (result.async) {
      const id = Number(result.id);
      return new Promise((resolve, reject) => {
        pendingPromises.set(id, { resolve, reject });
      });
    }
    return decodeContextValue(result.value);
  };
  const bridge: any = {
    registerExtension(infoJson: string, methodsJson: string, dispatchId: number) {
      const hostScratch = (globalThis as any).Scratch;
      if (!hostScratch?.extensions?.register) throw new Error('Scratch.extensions.register is not available');
      let info: any;
      try {
        info = JSON.parse(String(infoJson));
      } catch {
        info = {};
      }
      let methods: any[] = [];
      try {
        const parsed = JSON.parse(String(methodsJson));
        if (Array.isArray(parsed)) methods = parsed;
      } catch {
        methods = [];
      }
      const proxy: any = {};
      Object.defineProperty(proxy, 'getInfo', {
        value: () => JSON.parse(String(infoJson)),
        enumerable: true,
      });
      if (info?.id != null) proxy.id = String(info.id);
      for (const methodName of methods) {
        if (typeof methodName !== 'string' || methodName === 'getInfo') continue;
        proxy[methodName] = (...callArgs: any[]) => callContext(Number(dispatchId), methodName, callArgs);
      }
      return hostScratch.extensions.register(proxy);
    },
    resolvePromise(id: number, resultJson: string) {
      const entry = pendingPromises.get(Number(id));
      if (!entry) return;
      pendingPromises.delete(Number(id));
      try {
        const result = JSON.parse(String(resultJson));
        if (result?.ok) entry.resolve(decodeContextValue(result.value));
        else {
          const error = new Error(String(result?.error || 'Extension promise rejected'));
          if (result?.name) error.name = String(result.name);
          entry.reject(error);
        }
      } catch (error) {
        entry.reject(error);
      }
    },
    getRuntimeTargets() {
      const targets = activeVm?.runtime?.targets;
      return JSON.stringify(Array.isArray(targets) ? targets.map(targetSnapshot) : []);
    },
    getEditingTarget() {
      const target = activeVm?.editingTarget;
      return JSON.stringify(target ? targetSnapshot(target) : null);
    },
    log() {},
    atob(value: string) {
      return atob(value);
    },
    btoa(value: string) {
      return btoa(value);
    },
    setTimeout(callback: any, ms: number) {
      return Number(setTimeout(callback, ms));
    },
    clearTimeout(id: number) {
      clearTimeout(id);
    },
    setInterval(callback: any, ms: number) {
      return Number(setInterval(callback, ms));
    },
    clearInterval(id: number) {
      clearInterval(id);
    },
    fetch(url: string, onDone: any) {
      const fetchFn = (globalThis as any).fetch;
      if (!security.network || typeof fetchFn !== 'function') {
        onDone(null, 'Network access is disabled');
        return;
      }
      Promise.resolve(fetchFn(url))
        .then(async (response: any) => {
          const text = typeof response.text === 'function' ? await response.text() : '';
          onDone(
            JSON.stringify({
              ok: Boolean(response.ok),
              status: Number(response.status ?? 0),
              statusText: String(response.statusText ?? ''),
            }),
            null,
            text,
          );
        })
        .catch((error: any) => onDone(null, error?.message ?? String(error)));
    },
  };
  const sandbox = Object.assign(Object.create(null), { __fxBridge: bridge });
  const context = vmModule.createContext(sandbox, {
    name: `fx-extension:${url}`,
    codeGeneration: { strings: false, wasm: false },
  });
  new vmModule.Script(extensionBootstrap(constants, Boolean(security.network), castSource, colorSource), {
    filename: 'fx-extension-bootstrap.js',
  }).runInContext(context, { timeout: 1000 });
  dispatchFn = new vmModule.Script('globalThis.__fxDispatch').runInContext(context, { timeout: 1000 });
  new vmModule.Script('delete globalThis.__fxDispatch').runInContext(context, {
    timeout: 1000,
  });
  return { context };
}

function extensionBootstrap(
  constants: string,
  networkAllowed: boolean,
  castSource: string,
  colorSource: string,
): string {
  return String.raw`(function () {
  "use strict";
  const bridge = globalThis.__fxBridge;
  delete globalThis.__fxBridge;
  const data = ${constants};
  const jsonParse = JSON.parse;
  const jsonStringify = JSON.stringify;
  const console = {
    log() {}, info() {}, warn() {}, error() {}, debug() {}, trace() {},
  };
  function utf8Encode(text) {
    const out = [];
    for (let i = 0; i < text.length; i++) {
      let code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i++;
        }
      }
      if (code < 0x80) out.push(code);
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    }
    return new Uint8Array(out);
  }
  function utf8Decode(bytes) {
    const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    let out = "";
    for (let i = 0; i < source.length;) {
      const first = source[i++];
      let code = first;
      if (first >= 0xc0 && first < 0xe0) code = ((first & 31) << 6) | (source[i++] & 63);
      else if (first >= 0xe0 && first < 0xf0) code = ((first & 15) << 12) | ((source[i++] & 63) << 6) | (source[i++] & 63);
      else if (first >= 0xf0) code = ((first & 7) << 18) | ((source[i++] & 63) << 12) | ((source[i++] & 63) << 6) | (source[i++] & 63);
      if (code > 0xffff) {
        code -= 0x10000;
        out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 1023));
      } else out += String.fromCharCode(code);
    }
    return out;
  }
  class TextEncoder {
    get encoding() { return "utf-8"; }
    encode(text) { return utf8Encode(String(text == null ? "" : text)); }
  }
  class TextDecoder {
    constructor(label) { this.encoding = String(label || "utf-8").toLowerCase(); }
    decode(bytes) { return utf8Decode(bytes); }
  }
  class URLSearchParams {
    constructor(init) {
      this._values = [];
      if (typeof init === "string") {
        const text = init.replace(/^\?/, "");
        for (const part of text.split("&")) {
          if (!part) continue;
          const eq = part.indexOf("=");
          const key = eq < 0 ? part : part.slice(0, eq);
          const val = eq < 0 ? "" : part.slice(eq + 1);
          this._values.push([decodeURIComponent(key.replace(/\+/g, " ")), decodeURIComponent(val.replace(/\+/g, " "))]);
        }
      } else if (init && typeof init === "object") {
        for (const key of Object.keys(init)) this._values.push([String(key), String(init[key])]);
      }
    }
    get(key) { const hit = this._values.find(item => item[0] === String(key)); return hit ? hit[1] : null; }
    set(key, value) { this.delete(key); this._values.push([String(key), String(value)]); }
    append(key, value) { this._values.push([String(key), String(value)]); }
    delete(key) { this._values = this._values.filter(item => item[0] !== String(key)); }
    has(key) { return this._values.some(item => item[0] === String(key)); }
    entries() { return this._values[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
    toString() {
      return this._values.map(([key, value]) => encodeURIComponent(key) + "=" + encodeURIComponent(value)).join("&");
    }
  }
  class URL {
    constructor(input, base) {
      let value = String(input);
      if (!/^[a-z][a-z0-9+.-]*:/i.test(value) && base) {
        const baseText = String(base);
        const scheme = /^([a-z][a-z0-9+.-]*:)/i.exec(baseText);
        if (scheme) value = scheme[1] + "//local/" + value.replace(/^\/+/, "");
      }
      const match = /^([a-z][a-z0-9+.-]*:)(?:\/\/([^\/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/i.exec(value);
      if (!match) throw new TypeError("Invalid URL: " + value);
      this.protocol = match[1].toLowerCase();
      const authority = match[2] || "";
      this.host = authority;
      this.hostname = authority.replace(/:\d+$/, "");
      this.port = (/:([0-9]+)$/.exec(authority) || ["", ""])[1];
      this.pathname = match[3] || "/";
      this.search = match[4] != null ? "?" + match[4] : "";
      this.hash = match[5] != null ? "#" + match[5] : "";
      this.origin = authority ? this.protocol + "//" + authority : "null";
      this.href = this.protocol + (authority ? "//" + authority : "") + this.pathname + this.search + this.hash;
      this.searchParams = new URLSearchParams(this.search);
    }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }
  class Blob {
    constructor(parts, options) {
      this._bytes = utf8Encode((parts || []).map(part => typeof part === "string" ? part : utf8Decode(part)).join(""));
      this.type = String((options && options.type) || "");
      this.size = this._bytes.length;
    }
    text() { return Promise.resolve(utf8Decode(this._bytes)); }
    arrayBuffer() { return Promise.resolve(this._bytes.slice().buffer); }
  }
  function atob(value) { return bridge.atob(String(value)); }
  function btoa(value) { return bridge.btoa(String(value)); }
  function setTimeout(callback, ms, ...args) {
    return bridge.setTimeout(() => callback(...args), Number(ms) || 0);
  }
  function clearTimeout(id) { bridge.clearTimeout(Number(id)); }
  function setInterval(callback, ms, ...args) {
    return bridge.setInterval(() => callback(...args), Number(ms) || 0);
  }
  function clearInterval(id) { bridge.clearInterval(Number(id)); }
  const queueMicrotask = (callback) => Promise.resolve().then(callback);
  const navigator = { userAgent: "FxCore", language: "en-US", languages: ["en-US"] };
  const location = {
    href: "http://localhost/", origin: "http://localhost", protocol: "http:",
    host: "localhost", hostname: "localhost", pathname: "/", search: "", hash: "",
    assign() {}, replace() {}, reload() {},
  };
  function safeElement(tag) {
    return {
      tagName: String(tag).toUpperCase(), style: {}, textContent: "", innerHTML: "",
      getContext() { return null; }, appendChild() {}, setAttribute() {},
      addEventListener() {}, removeEventListener() {}, remove() {}, click() {},
    };
  }
  const document = {
    createElement: safeElement,
    createTextNode: (text) => ({ textContent: String(text) }),
    body: { appendChild() {}, removeChild() {}, children: [] },
    head: { appendChild() {}, removeChild() {}, children: [] },
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {}, removeEventListener() {},
  };
  function permissive(label) {
    const cache = new Map();
    let proxy;
    const fn = function () { return proxy; };
    proxy = new Proxy(fn, {
      get(target, prop) {
        if (prop === "then") return undefined;
        if (prop === Symbol.toPrimitive) return () => label;
        if (prop === "toString" || prop === "valueOf" || prop === "toJSON") return () => label;
        if (typeof prop === "symbol") return target[prop];
        if (!cache.has(prop)) cache.set(prop, permissive(label + "." + String(prop)));
        return cache.get(prop);
      },
      set() { return true; },
      has() { return true; },
      apply() { return proxy; },
    });
    return proxy;
  }
  const Cast = ${castSource};
  const Color = ${colorSource};
  const Clone = { simple: (value) => JSON.parse(JSON.stringify(value)) };
  function safePromise(value) { return new Promise((resolve) => resolve(value)); }
  function rejectedPromise(message) { return new Promise((_, reject) => reject(new Error(message))); }
  const fetchImpl = function (input, options) {
    const target = typeof input === "string" ? input : (input && input.url) || String(input);
    if (!/^https?:\/\//i.test(target)) {
      if (/^data:/i.test(target)) {
        return new Promise((resolve) => {
          const comma = target.indexOf(",");
          const meta = target.slice(0, comma);
          const payload = target.slice(comma + 1);
          let bytes;
          if (/;base64/i.test(meta)) {
            const raw = atob(payload);
            bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
          } else bytes = utf8Encode(decodeURIComponent(payload));
          const text = utf8Decode(bytes);
          resolve(makeResponse(true, 200, "OK", text));
        });
      }
      return rejectedPromise("Permission to fetch " + target + " rejected.");
    }
    return new Promise((resolve, reject) => {
      try {
        bridge.fetch(target, (infoJson, error, text) => {
          if (error) reject(new Error(String(error)));
          else {
            let info;
            try { info = jsonParse(String(infoJson)); }
            catch (parseError) { info = { ok: false, status: 0, statusText: "" }; }
            resolve(makeResponse(info.ok, info.status, info.statusText, text || ""));
          }
        });
      } catch (error) { reject(error); }
    });
  };
  function makeResponse(ok, status, statusText, text) {
    const bytes = utf8Encode(text);
    return {
      ok: Boolean(ok), status, statusText, url: "",
      text: () => Promise.resolve(text),
      json: () => Promise.resolve().then(() => JSON.parse(text)),
      arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
      blob: () => Promise.resolve(new Blob([text])),
      headers: { get: () => null, has: () => false },
    };
  }
  function checkExternalURL(url) {
    const value = String(url);
    if (!/^(http:|https:|data:|blob:)/.test(value)) {
      throw new Error("Unsupported URL: " + value);
    }
  }
  const external = {
    importModule: () => rejectedPromise("Scratch.external is not available"),
    fetch: async (url) => {
      checkExternalURL(url);
      if (!/^(data|blob):/i.test(String(url)) && !${networkAllowed ? 'true' : 'false'}) {
        throw new Error("Permission to fetch " + url + " rejected.");
      }
      const response = await fetchImpl(String(url));
      if (!response.ok) throw new Error("HTTP " + response.status + " fetching " + url);
      return response;
    },
    dataURL: async (url) => {
      const response = await external.fetch(url);
      return "data:text/plain;charset=utf-8," + encodeURIComponent(await response.text());
    },
    blob: async (url) => (await external.fetch(url)).blob(),
    evalAndReturn: () => rejectedPromise("Scratch.external is not available"),
  };
  const translate = Object.defineProperty(
    Object.assign((message) => typeof message === "string" ? message : (message && typeof message === "object" && typeof message.default === "string" ? message.default : ""), { setup() {} }),
    "language",
    { get: () => "en", enumerable: true },
  );
  const threadStates = new Map();
  const stackFrameStates = new Map();
  function createUtil(info) {
    const util = {};
    if (info.threadId != null) {
      let threadState = threadStates.get(info.threadId);
      if (!threadState) {
        threadState = {
          id: info.threadId,
          variables: Object.create(null),
          stopThisScript() {},
          stopThisScriptAndBranch() {},
        };
        threadStates.set(info.threadId, threadState);
      }
      util.thread = threadState;
    }
    if (info.stackFrameId != null) {
      let frame = stackFrameStates.get(info.stackFrameId);
      if (!frame) {
        frame = {};
        stackFrameStates.set(info.stackFrameId, frame);
      }
      util.stackFrame = frame;
    }
    if (info.target) util.target = info.target;
    util.startBranch = function () {};
    util.stopThisScript = function () {};
    util.yield = function () {};
    util.redrawRequested = false;
    return util;
  }
  const extensionInstances = new Map();
  let nextDispatchId = 1;
  let nextPromiseId = 1;
  function encodeResultValue(value) {
    if (typeof value === "undefined") return { t: "undefined" };
    if (typeof value === "number" && !Number.isFinite(value)) return { t: "json", v: null };
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return { t: "json", v: value };
    if (typeof value === "bigint") return { t: "string", v: String(value) };
    if (typeof value === "object") {
      try { return { t: "json", v: jsonParse(jsonStringify(value)) }; }
      catch (error) { return { t: "string", v: String(value) }; }
    }
    return { t: "string", v: String(value) };
  }
  function finishAsync(promiseId, ok, value) {
    if (ok) {
      const result = { ok: true, async: false, value: encodeResultValue(value) };
      bridge.resolvePromise(promiseId, jsonStringify(result));
    } else {
      const error = value;
      const result = {
        ok: false,
        async: false,
        error: String((error && error.message) || error),
        name: (error && error.name) || "Error",
      };
      bridge.resolvePromise(promiseId, jsonStringify(result));
    }
  }
  function dispatch(dispatchId, methodName, argsJson, utilJson) {
    try {
      const instance = extensionInstances.get(dispatchId);
      if (!instance) throw new Error("Unknown extension instance");
      const method = instance[methodName];
      if (typeof method !== "function") throw new Error("Extension method not found: " + methodName);
      const args = jsonParse(argsJson);
      let result;
      if (utilJson !== "null") {
        const util = createUtil(jsonParse(utilJson));
        result = method.apply(instance, [args[0], util]);
      } else {
        result = method.apply(instance, args);
      }
      if (result && typeof result.then === "function") {
        const promiseId = nextPromiseId++;
        result.then(
          function (value) { finishAsync(promiseId, true, value); },
          function (error) { finishAsync(promiseId, false, error); },
        );
        return jsonStringify({ ok: true, async: true, id: promiseId });
      }
      return jsonStringify({ ok: true, async: false, value: encodeResultValue(result) });
    } catch (error) {
      return jsonStringify({
        ok: false,
        async: false,
        error: String((error && error.message) || error),
        name: (error && error.name) || "Error",
      });
    }
  }
  function registerExtension(extension) {
    const dispatchId = nextDispatchId++;
    extensionInstances.set(dispatchId, extension);
    let info;
    try {
      info = extension && typeof extension.getInfo === "function" ? extension.getInfo() : extension;
    } catch (error) {
      throw new Error("getInfo failed: " + String((error && error.message) || error));
    }
    if (!info || typeof info !== "object") info = {};
    const methods = [];
    const seen = new Set();
    let current = extension;
    while (current && current !== Object.prototype) {
      const names = Object.getOwnPropertyNames(current);
      for (let index = 0; index < names.length; index++) {
        const name = names[index];
        if (name === "constructor" || name === "getInfo" || seen.has(name)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(current, name);
        if (descriptor && typeof descriptor.value === "function") {
          seen.add(name);
          methods.push(name);
        }
      }
      current = Object.getPrototypeOf(current);
    }
    let infoJson;
    let methodsJson;
    try { infoJson = jsonStringify(info); } catch (error) { infoJson = "{}"; }
    try { methodsJson = jsonStringify(methods); } catch (error) { methodsJson = "[]"; }
    return bridge.registerExtension(infoJson, methodsJson, dispatchId);
  }
  function runtimeTargets() {
    try {
      const text = bridge.getRuntimeTargets();
      return text ? jsonParse(String(text)) : [];
    } catch (error) { return []; }
  }
  function editingTargetSnapshot() {
    try {
      const text = bridge.getEditingTarget();
      return text ? jsonParse(String(text)) : null;
    } catch (error) { return null; }
  }
  const runtimeObject = new Proxy({
    get targets() { return runtimeTargets(); },
    getSpriteTargetByName: function (name) {
      const targets = runtimeTargets();
      for (let index = 0; index < targets.length; index++) {
        if (targets[index] && targets[index].name === String(name)) return targets[index];
      }
      return null;
    },
    on: function () {},
    off: function () {},
  }, {
    get: function (target, prop) {
      if (prop === "then") return undefined;
      if (prop in target) return target[prop];
      if (typeof prop === "symbol") return undefined;
      return permissive("Scratch.vm.runtime." + String(prop));
    },
    set: function (target, prop, value) { target[prop] = value; return true; },
  });
  const vmObject = new Proxy({
    runtime: runtimeObject,
    get editingTarget() { return editingTargetSnapshot(); },
  }, {
    get: function (target, prop) {
      if (prop === "then") return undefined;
      if (prop in target) return target[prop];
      if (typeof prop === "symbol") return undefined;
      return permissive("Scratch.vm." + String(prop));
    },
    set: function (target, prop, value) { target[prop] = value; return true; },
  });
  const Scratch = {
    extensions: {
      unsandboxed: undefined,
      isPenguinMod: undefined,
      register(extension) {
        try { return registerExtension(extension); }
        catch (error) { throw new Error(String((error && error.message) || error)); }
      },
    },
    BlockType: data.BlockType,
    ArgumentType: data.ArgumentType,
    ArgumentAlignment: data.ArgumentAlignment,
    BlockShape: data.BlockShape,
    NotchShape: data.NotchShape,
    TargetType: data.TargetType,
    Cast,
    Clone,
    Color,
    external,
    translate,
    canFetch: (input) => {
      const target = typeof input === "string" ? input : (input && input.url) || String(input);
      if (/^(data|blob):/i.test(target)) return safePromise(true);
      return safePromise(${networkAllowed ? 'true' : 'false'});
    },
    fetch: async (input, options) => {
      if (!(await Scratch.canFetch(input))) {
        const target = typeof input === "string" ? input : (input && input.url) || String(input);
        throw new Error("Permission to fetch " + target + " rejected.");
      }
      return fetchImpl(input, options);
    },
    canOpenWindow: () => safePromise(false),
    openWindow: () => rejectedPromise("Scratch.openWindow is not available"),
    canRedirect: () => safePromise(false),
    redirect: () => rejectedPromise("Scratch.redirect is not available"),
    canRecordAudio: () => safePromise(false),
    canRecordVideo: () => safePromise(false),
    canReadClipboard: () => safePromise(false),
    canNotify: () => safePromise(false),
    canGeolocate: () => safePromise(false),
    canEmbed: () => safePromise(false),
    canUnsandbox: () => safePromise(false),
    canScreenshotCamera: () => safePromise(false),
    canDownload: () => safePromise(false),
    download: () => rejectedPromise("Scratch.download is not available"),
    vm: vmObject,
    renderer: permissive("Scratch.renderer"),
    gui: permissive("Scratch.gui"),
    runtime: permissive("Scratch.runtime"),
    stage: permissive("Scratch.stage"),
  };
  globalThis.Scratch = Scratch;
  globalThis.ScratchExtensions = { extensions: Scratch.extensions };
  globalThis.console = console;
  globalThis.TextEncoder = TextEncoder;
  globalThis.TextDecoder = TextDecoder;
  globalThis.URL = URL;
  globalThis.URLSearchParams = URLSearchParams;
  globalThis.Blob = Blob;
  globalThis.atob = atob;
  globalThis.btoa = btoa;
  globalThis.setTimeout = setTimeout;
  globalThis.clearTimeout = clearTimeout;
  globalThis.setInterval = setInterval;
  globalThis.clearInterval = clearInterval;
  globalThis.queueMicrotask = queueMicrotask;
  globalThis.navigator = navigator;
  globalThis.location = location;
  globalThis.document = document;
  globalThis.window = globalThis;
  globalThis.self = globalThis;
  if (${networkAllowed ? 'true' : 'false'}) globalThis.fetch = fetchImpl;
  globalThis.__fxDispatch = dispatch;
})();`;
}

function loadVmModules(): any {
  if (modules) return modules;
  installGlobals();
  let api: any;
  let label: string;
  if (bundleSource !== null) {
    label = bundleFile ?? path.join(process.cwd(), 'fx-vm-bundle.js');
    api = loadBundleFromSource(bundleSource, label);
  } else {
    label = bundlePath();
    const require = createRequire(label);
    api = require(label);
  }
  if (typeof api?.VirtualMachine !== 'function' || !api.centralDispatch || !api.extensionApi)
    throw new Error(`The PenguinMod VM at ${label} did not export the expected API.`);
  modules = api;
  return modules;
}

export function createStorage(): any {
  return {
    AssetType,
    DataFormat,
    createAsset(assetType: any, dataFormat: string, data: Uint8Array, assetId: string | null, generateId: boolean) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(data ?? []);
      return {
        assetType,
        dataFormat,
        data: bytes,
        assetId: assetId ?? (generateId ? md5hex(bytes) : null),
        clean: true,
        encodeDataURI() {
          return `data:${dataFormat};base64,${encodeBase64Bytes(bytes)}`;
        },
        decodeText() {
          return new TextDecoder().decode(bytes);
        },
        encodeTextData(text: string) {
          this.data = new TextEncoder().encode(text);
          this.assetId = md5hex(this.data);
        },
      };
    },
  };
}

export function createRenderer(): any {
  let nextId = 0;
  const skins: Record<number, any> = {};
  const emptyBounds = () => ({ left: 0, right: 0, top: 0, bottom: 0 });
  const createSkin = (size: [number, number] = [0, 0]) => {
    const skinId = nextId++;
    skins[skinId] = {
      id: skinId,
      renderQuality: 1,
      _size: size,
      _setTexture() {},
    };
    return skinId;
  };
  return {
    _allSkins: skins,
    _groupOrdering: [],
    useHighQualityRender: true,
    setLayerGroupOrdering() {},
    setPrivateSkinAccess() {},
    setUseHighQualityRender() {},
    setRenderOffscreen() {},
    setStageSize() {},
    draw() {},
    markDrawableAsNoninteractive() {},
    createDrawable() {
      return nextId++;
    },
    destroyDrawable() {},
    updateDrawableSkinId() {},
    updateDrawablePosition() {},
    updateDrawableDirectionScale() {},
    updateDrawableVisible() {},
    updateDrawableEffect() {},
    setDrawableOrder() {},
    getDrawableOrder() {
      return 0;
    },
    getFencedPositionOfDrawable(_id: number, position: any) {
      return position;
    },
    getBounds: emptyBounds,
    getBoundsForBubble: emptyBounds,
    isTouchingDrawables() {
      return false;
    },
    drawableTouching() {
      return false;
    },
    getTouchingDrawablesPoint() {
      return [];
    },
    isTouchingColor() {
      return false;
    },
    createSVGSkin() {
      return createSkin();
    },
    createBitmapSkin() {
      return createSkin();
    },
    createPenSkin() {
      return createSkin();
    },
    createTextSkin() {
      return createSkin();
    },
    updateTextSkin() {},
    destroySkin(skinId: number) {
      delete skins[skinId];
    },
    getSkinSize(skinId: number) {
      return skins[skinId] ? skins[skinId]._size : [0, 0];
    },
    getCurrentSkinSize(skinId: number) {
      return this.getSkinSize(skinId);
    },
    getNativeSize() {
      return [480, 360];
    },
    getSkinRotationCenter() {
      return [0, 0];
    },
    penClear() {},
    penLine() {},
    penPoint() {},
    penStamp() {},
    penTranslate() {},
  };
}

export function createVm(options: ProjectLoaderOptions = {}): any {
  const { VirtualMachine, centralDispatch } = loadVmModules();
  activeOptions = options;
  activeSecurity = {
    network: Boolean(options.security?.network),
    filesystem: Boolean(options.security?.filesystem),
  };
  centralDispatch.services = {};
  const allowedUrls = new Set((options.allowedExtensionUrls ?? []).map(String));
  const allowed = (url: string) => Boolean(options.allowProjectExtensions) || allowedUrls.has(String(url));
  const vm = new VirtualMachine();
  activeVm = vm;
  // Some built-ins read the editor's global `vm` (and `window.vm`).
  (globalThis as any).vm = vm;
  vm.attachStorage(createStorage());
  vm.attachRenderer(createRenderer());
  vm.securityManager.canLoadExtensionFromProject = (url: string) => Promise.resolve(allowed(url));
  // The VM has no Node worker loader. The core's script runner executes
  // untrusted extension sources in a restricted context instead.
  vm.securityManager.getSandboxMode = () => Promise.resolve('unsandboxed');
  vm.securityManager.rewriteExtensionURL = (url: string) => {
    try {
      if (/^(data|blob):/i.test(url)) return Promise.resolve(url);
      return Promise.resolve(rewriteExtensionUrl(url).url);
    } catch {
      return Promise.resolve(url);
    }
  };
  vm.securityManager.canFetch = (url: string) => {
    if (/^(data|blob):/i.test(String(url))) return Promise.resolve(true);
    return Promise.resolve(Boolean(activeSecurity.network));
  };
  vm.securityManager.canOpenWindow = () => Promise.resolve(false);
  vm.securityManager.canRedirect = () => Promise.resolve(false);
  vm.securityManager.canRecordAudio = () => Promise.resolve(false);
  vm.securityManager.canRecordVideo = () => Promise.resolve(false);
  vm.securityManager.canReadClipboard = () => Promise.resolve(false);
  vm.securityManager.canNotify = () => Promise.resolve(false);
  vm.securityManager.canGeolocate = () => Promise.resolve(false);
  vm.securityManager.canEmbed = () => Promise.resolve(false);
  vm.securityManager.canUnsandbox = () => Promise.resolve(true);
  vm.securityManager.canScreenshotCamera = () => Promise.resolve(false);
  vm.securityManager.canDownload = () => Promise.resolve(false);
  return vm;
}

export async function loadProject(sb3: Uint8Array, options: ProjectLoaderOptions = {}): Promise<VmProject> {
  const vm = createVm(options);
  const originalLog = console.log;
  console.log = () => {};
  try {
    await vm.loadProject(sb3);
  } catch (error) {
    try {
      vm.stopAll();
    } catch {
      // Keep the load error.
    }
    throw error;
  } finally {
    console.log = originalLog;
  }
  return vm;
}
