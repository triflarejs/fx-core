/**
 * Browser project loader for the vendored PenguinMod VM.
 *
 * `installVendoredVm()` loads `vendor/browser/scratch-vm.js`, builds a headless
 * VM with in-memory storage and a no-op renderer, and registers it as the
 * project loader. The packager/VM bundles are shipped with this package, so a
 * browser host needs no separate scratch-vm dependency.
 */
import { loadClassicScript } from './browser-script.js';
import { encodeBase64Bytes } from './base64.js';
import { md5hex } from './sb3.js';
import { rewriteExtensionUrl } from './extension-urls.js';
import { type ProjectLoaderOptions, type VmProject, setProjectLoader } from './runtime/types.js';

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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function createStorage(): any {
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
          return `data:${dataFormat};base64,${encodeBase64Bytes(this.data)}`;
        },
        decodeText() {
          return decoder.decode(this.data);
        },
        encodeTextData(text: string) {
          this.data = encoder.encode(text);
          this.assetId = md5hex(this.data);
        },
      };
    },
  };
}

function createRenderer(): any {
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

function vmExportsOrNull(): any {
  return (globalThis as any).FXVM?.default ?? (globalThis as any).FXVM;
}

/** The VM bundle exports, either as `FXVM` or `FXVM.default`. */
function vmExports(): any {
  const api = (globalThis as any).FXVM?.default ?? (globalThis as any).FXVM;
  if (typeof api?.VirtualMachine !== 'function')
    throw new Error('The PenguinMod VM bundle is not loaded; call installVendoredVm() or loadVendoredVm() first');
  return api;
}

/** Build a headless VM with in-memory storage and a no-op renderer. */
export function createBrowserVm(options: ProjectLoaderOptions = {}): VmProject {
  const api = vmExports();
  api.centralDispatch.services = {};
  const trusted = new Set((options.trustedExtensionUrls ?? []).map(String));
  const allowedUrls = new Set((options.allowedExtensionUrls ?? []).map(String));
  const allowed = (url: string) =>
    Boolean(options.allowProjectExtensions) || trusted.has(String(url)) || allowedUrls.has(String(url));
  const vm = new api.VirtualMachine();
  // Some built-ins read the editor's global `vm` (`window.vm` in a browser).
  (globalThis as any).vm = vm;
  vm.attachStorage(createStorage());
  vm.attachRenderer(createRenderer());
  vm.securityManager.canLoadExtensionFromProject = (url: string) => Promise.resolve(allowed(url));
  vm.securityManager.getSandboxMode = (url: string) => {
    if (trusted.has(String(url))) return Promise.resolve('unsandboxed');
    const mode = options.extensionSandboxModes?.[String(url)];
    if (mode === 'iframe') return Promise.resolve('iframe');
    if (mode === 'worker' && typeof Worker === 'function') return Promise.resolve('worker');
    return Promise.resolve(typeof Worker === 'function' ? 'worker' : 'iframe');
  };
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
    return Promise.resolve(Boolean(options.security?.network));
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

/** Load an sb3/pmp byte array into a fresh browser VM. */
export async function loadProjectInVm(sb3: Uint8Array, options: ProjectLoaderOptions = {}): Promise<VmProject> {
  const vm = createBrowserVm(options);
  const bytes = sb3 instanceof Uint8Array ? sb3.buffer.slice(sb3.byteOffset, sb3.byteOffset + sb3.byteLength) : sb3;
  try {
    await vm.loadProject(bytes);
  } catch (error) {
    try {
      vm.stopAll();
    } catch {
      // The VM may already be stopped; the original load error matters more.
    }
    throw error;
  }
  return vm;
}

export interface VendoredVmOptions extends ProjectLoaderOptions {
  /** Where the browser bundle is served. Defaults to the packaged vendor path. */
  url?: string | URL;
}

/** Serve URL of the vendored VM bundle next to this module. */
export function vendoredVmUrl(): URL {
  // Keep this non-literal so bundlers do not try to emit the 7 MB artifact as
  // a build asset; it ships under `vendor/` in the package instead.
  const base = import.meta.url;
  return new URL('../vendor/browser/scratch-vm.js', base);
}

/** Globals the VM bundle touches at import time in a worker. */
function installWorkerGlobals(): void {
  const global = globalThis as any;
  global.window ??= global;
  global.self ??= global;
  global.location ??= {
    search: '',
    href: 'http://localhost/',
    origin: 'http://localhost',
    protocol: 'http:',
    host: 'localhost',
    hostname: 'localhost',
    pathname: '/',
    hash: '',
  };
  global.DOMParser ??= class {
    parseFromString() {
      const empty = () => [];
      return {
        querySelectorAll: empty,
        getElementsByTagName: empty,
        querySelector: () => null,
      };
    }
  };
  global.document ??= {
    createElement: (tagName: string) => ({
      tagName: String(tagName).toUpperCase(),
      style: {},
      src: '',
      onload: null as any,
      onerror: null as any,
      getContext: () => null,
      appendChild() {},
      setAttribute() {},
      addEventListener() {},
      remove() {},
    }),
    body: {
      appendChild(node: any) {
        // Trusted unsandboxed extensions are loaded by appending a script
        // element with a blob: URL. A worker has no DOM, so fetch the source
        // and evaluate it in the worker's global scope instead.
        if (node?.tagName !== 'SCRIPT' || !node.src) return;
        const src = String(node.src);
        fetch(src)
          .then((response: any) => {
            if (!response.ok) throw new Error(`Could not load ${src}: HTTP ${response.status}`);
            return response.text();
          })
          .then((source: string) => {
            (0, eval)(`${source}\n//# sourceURL=${src}`);
            node.onload?.();
          })
          .catch((error: any) => node.onerror?.(error));
      },
    },
    querySelector: () => null,
    addEventListener() {},
  };
}

/** Load the bundle without a document: importScripts or a fetched IIFE. */
async function loadBundleInWorker(url: string | URL): Promise<void> {
  installWorkerGlobals();
  const href = String(url);
  const importScripts = (globalThis as any).importScripts;
  if (typeof importScripts === 'function') {
    try {
      importScripts(href);
      return;
    } catch {
      // Module workers expose importScripts but reject it; fetch instead.
    }
  }
  const response = await fetch(href);
  if (!response.ok) throw new Error(`Could not load ${href}: HTTP ${response.status}`);
  const source = await response.text();
  // An indirect eval's top-level `var` is not reliably visible on globalThis
  // in a module worker, so attach the bundle export explicitly.
  new Function(`${source}\n;globalThis.FXVM = FXVM;`)();
}

let loadedVmUrl: string | null = null;

/** Load the packaged VM bundle into the current page or worker. */
export async function loadVendoredVm(options: VendoredVmOptions = {}): Promise<void> {
  const requestedUrl = options.url != null ? String(options.url) : null;
  if (typeof vmExportsOrNull()?.VirtualMachine === 'function') {
    if (requestedUrl != null && loadedVmUrl !== requestedUrl) {
      throw new Error(
        loadedVmUrl == null
          ? `A PenguinMod VM bundle is already loaded and cannot be replaced with ${requestedUrl} in the same worker`
          : `The PenguinMod VM bundle is already loaded from ${loadedVmUrl}; cannot load ${requestedUrl} in the same worker`,
      );
    }
    return;
  }
  const url = requestedUrl ?? String(vendoredVmUrl());
  if (typeof document === 'undefined') {
    await loadBundleInWorker(url);
  } else {
    await loadClassicScript(url);
  }
  vmExports();
  loadedVmUrl = url;
}

/**
 * Load the vendored VM and register it as the project loader.
 * Test and run execution then work without any host wiring.
 */
export async function installVendoredVm(options: VendoredVmOptions = {}): Promise<void> {
  await loadVendoredVm(options);
  const defaults: ProjectLoaderOptions = {
    allowProjectExtensions: options.allowProjectExtensions,
    trustedExtensionUrls: options.trustedExtensionUrls,
  };
  setProjectLoader((sb3, runOptions) => loadProjectInVm(sb3, { ...defaults, ...runOptions }));
}
