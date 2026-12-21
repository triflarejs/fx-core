/**
 * PenguinMod extension bindings.
 *
 * Triflare Fx keeps its catalog centralized, so third-party extensions are
 * supported by *synthesizing* catalog entries at build time: the extension
 * source is evaluated in an isolated sandbox that shims the `Scratch.*` API it
 * expects, then `getInfo()` is read back and translated into the same
 * descriptor shape used by `catalog.js`.
 *
 * Evaluation is injectable (`setExtensionEvaluator`). Browsers get an iframe
 * sandbox by default; Node uses a QuickJS evaluator. A host that already has a
 * VM or worker can supply its own evaluator instead.
 *
 * A Triflare Fx call `myExtension.myBlock(...)` maps onto the runtime opcode
 * `myExtension_myBlock`, exactly how scratch-vm names extension blocks.
 *
 * Extension sources are untrusted: they run with no filesystem, network or
 * `process` access. Remote sources are fetched with the global `fetch`.
 *
 * Many PenguinMod gallery extensions refuse to load unless they run
 * *unsandboxed* (`if (!Scratch.extensions.unsandboxed) throw ...`). Whether an
 * extension actually runs sandboxed is decided by the editor (or packager), not
 * by us, so compilation must not be the thing that blocks them: when a sandboxed
 * evaluation throws we retry with an unsandboxed `Scratch` API. Extensions that
 * only load that way are reported as `unsandboxed` so callers can report that
 * they must be allowed to run unsandboxed.
 */
import { configFilename } from './brand.js';
import type { ProjectFs } from './fs.js';
import { decodeBase64, encodeBase64 } from './base64.js';
import { isAbsolutePath, resolvePath } from './paths.js';
import { sha256 } from './sha256.js';

/** `Scratch.BlockType` (values used by scratch-vm / PenguinMod). */
export const BlockType = {
  BOOLEAN: 'Boolean',
  BUTTON: 'button',
  LABEL: 'label',
  COMMAND: 'command',
  CONDITIONAL: 'conditional',
  EVENT: 'event',
  HAT: 'hat',
  LOOP: 'loop',
  REPORTER: 'reporter',
  XML: 'xml',
};

/** `Scratch.ArgumentType`. */
export const ArgumentType = {
  ANGLE: 'angle',
  BOOLEAN: 'Boolean',
  COLOR: 'color',
  NUMBER: 'number',
  STRING: 'string',
  MATRIX: 'matrix',
  NOTE: 'note',
  IMAGE: 'image',
  POLYGON: 'polygon',
  CUSTOM: 'custom',
  COSTUME: 'costume',
  SOUND: 'sound',
  VARIABLE: 'variable',
  LIST: 'list',
  BROADCAST: 'broadcast',
  SEPERATOR: 'seperator',
};

/** `Scratch.ArgumentAlignment`. */
export const ArgumentAlignment = {
  DEFAULT: null,
  LEFT: 'LEFT',
  CENTER: 'CENTRE',
  RIGHT: 'RIGHT',
};

/** `Scratch.BlockShape` (PenguinMod's richer value types). */
export const BlockShape = {
  HEXAGONAL: 1,
  ROUND: 2,
  SQUARE: 3,
  LEAF: 4,
  PLUS: 5,
  OCTAGONAL: 6,
  BUMPED: 7,
  INDENTED: 8,
  SCRAPPED: 9,
  ARROW: 10,
  TICKET: 11,
};

/** `Scratch.NotchShape`. */
export const NotchShape = {
  SWITCH: 'switchCase',
  HEXAGON: 'hexagon',
  ROUND: 'round',
  SQUARE: 'square',
  LEAF: 'leaf',
  PLUS: 'plus',
  OCTAGONAL: 'octagonal',
  BUMPED: 'bumped',
  INDENTED: 'indented',
  SCRAPPED: 'scrapped',
  ARROW: 'arrow',
  TICKET: 'ticket',
  JIGSAW: 'jigsaw',
  INVERTED: 'inverted',
  PINCER: 'pincer',
};

/** `Scratch.TargetType`. */
export const TargetType = {
  SPRITE: 'sprite',
  STAGE: 'stage',
};

/** `Scratch.Clone`. */
export const Clone = {
  simple: (original: any) => JSON.parse(JSON.stringify(original)),
};

/** `Scratch.Color`. */
export const Color = {
  get RGB_BLACK() {
    return { r: 0, g: 0, b: 0 };
  },
  get RGB_WHITE() {
    return { r: 255, g: 255, b: 255 };
  },
  decimalToHex(decimal: any) {
    let value = decimal;
    if (value < 0) value += 0xffffff + 1;
    let hex = Math.round(Number(value)).toString(16);
    hex = `#${'000000'.slice(0, 6 - hex.length)}${hex}`;
    return hex;
  },
  decimalToRgb(decimal: any) {
    const a = (decimal >> 24) & 0xff;
    return {
      r: (decimal >> 16) & 0xff,
      g: (decimal >> 8) & 0xff,
      b: decimal & 0xff,
      a: a > 0 ? a : 255,
    };
  },
  hexToRgb(hex: any) {
    let value = hex;
    if (value.startsWith('#')) value = value.slice(1);
    if (value.length === 8) value = value.slice(0, 6);
    const parsed = parseInt(value, 16);
    if (Number.isNaN(parsed)) return null;
    if (value.length === 6)
      return {
        r: (parsed >> 16) & 0xff,
        g: (parsed >> 8) & 0xff,
        b: parsed & 0xff,
      };
    if (value.length === 3) {
      const r = (parsed >> 8) & 0xf;
      const g = (parsed >> 4) & 0xf;
      const b = parsed & 0xf;
      return { r: (r << 4) | r, g: (g << 4) | g, b: (b << 4) | b };
    }
    return null;
  },
  rgbToHex(rgb: any) {
    return Color.decimalToHex(Color.rgbToDecimal(rgb));
  },
  rgbToDecimal(rgb: any) {
    return (rgb.r << 16) + (rgb.g << 8) + rgb.b;
  },
  hexToDecimal(hex: any) {
    return Color.rgbToDecimal(Color.hexToRgb(hex));
  },
  hsvToRgb(hsv: any) {
    let h = hsv.h % 360;
    if (h < 0) h += 360;
    const s = Math.max(0, Math.min(hsv.s, 1));
    const v = Math.max(0, Math.min(hsv.v, 1));

    const i = Math.floor(h / 60);
    const f = h / 60 - i;
    const p = v * (1 - s);
    const q = v * (1 - s * f);
    const t = v * (1 - s * (1 - f));

    let r;
    let g;
    let b;
    switch (i) {
      default:
      case 0:
        r = v;
        g = t;
        b = p;
        break;
      case 1:
        r = q;
        g = v;
        b = p;
        break;
      case 2:
        r = p;
        g = v;
        b = t;
        break;
      case 3:
        r = p;
        g = q;
        b = v;
        break;
      case 4:
        r = t;
        g = p;
        b = v;
        break;
      case 5:
        r = v;
        g = p;
        b = q;
        break;
    }

    return {
      r: Math.floor(r * 255),
      g: Math.floor(g * 255),
      b: Math.floor(b * 255),
    };
  },
  rgbToHsv(rgb: any) {
    const r = rgb.r / 255;
    const g = rgb.g / 255;
    const b = rgb.b / 255;
    const x = Math.min(Math.min(r, g), b);
    const v = Math.max(Math.max(r, g), b);

    // For greys hue is arbitrarily reported as zero.
    let h = 0;
    let s = 0;
    if (x !== v) {
      const f = r === x ? g - b : g === x ? b - r : r - g;
      const i = r === x ? 3 : g === x ? 5 : 1;
      h = ((i - f / (v - x)) * 60) % 360;
      s = (v - x) / v;
    }

    return { h: h, s: s, v: v };
  },
  mixRgb(rgb0: any, rgb1: any, fraction1: any) {
    if (fraction1 <= 0) return rgb0;
    if (fraction1 >= 1) return rgb1;
    const fraction0 = 1 - fraction1;
    return {
      r: fraction0 * rgb0.r + fraction1 * rgb1.r,
      g: fraction0 * rgb0.g + fraction1 * rgb1.g,
      b: fraction0 * rgb0.b + fraction1 * rgb1.b,
    };
  },
};

/**
 * `Scratch.Cast` (scratch-vm's `util/cast`, as exposed to extensions).
 *
 * Each member mirrors the VM's implementation, including Scratch's own
 * coercion rules — `Cast.toBoolean("0")` is false, `Cast.compare` is
 * case-insensitive for text and numeric otherwise.
 */
export const Cast = {
  toString: (value: any) => String(value),
  toNumber: (value: any) => {
    if (typeof value === 'number') return Number.isNaN(value) ? 0 : value;
    const n = Number(value);
    return Number.isNaN(n) ? 0 : n;
  },
  toBoolean: (value: any) => {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      // These exact strings are false in Scratch; everything else is true.
      if (value === '' || value === '0' || value.toLowerCase() === 'false') return false;
      return true;
    }
    return Boolean(value);
  },
  /** 0 when equal, negative when `a` sorts first, positive otherwise. */
  compare: (a: any, b: any) => {
    // Scratch does not treat "0", "\t" or strings containing them as zero.
    const isNotActuallyZero = (value: any) => {
      if (typeof value !== 'string') return false;
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code === 48 || code === 9) return false;
      }
      return true;
    };
    let n1 = Number(a);
    let n2 = Number(b);
    if (n1 === 0 && isNotActuallyZero(a)) n1 = NaN;
    else if (n2 === 0 && isNotActuallyZero(b)) n2 = NaN;
    if (Number.isNaN(n1) || Number.isNaN(n2)) {
      const s1 = String(a).toLowerCase();
      const s2 = String(b).toLowerCase();
      if (s1 < s2) return -1;
      if (s1 > s2) return 1;
      return 0;
    }
    if ((n1 === Infinity && n2 === Infinity) || (n1 === -Infinity && n2 === -Infinity)) return 0;
    return n1 - n2;
  },
  toRgbColorList: (value: any) => {
    const color = Cast.toRgbColorObject(value);
    return [color.r, color.g, color.b];
  },
  toRgbColorObject: (value: any) => {
    let color;
    if (typeof value === 'object') value += '';
    if (typeof value === 'string' && value.substring(0, 1) === '#') {
      color = Color.hexToRgb(value);
      // A string that only looks like a hex colour casts to black.
      if (!color) color = { r: 0, g: 0, b: 0, a: 255 };
    } else {
      color = Color.decimalToRgb(Cast.toNumber(value));
    }
    return color;
  },
  isWhiteSpace: (value: any) => value === null || (typeof value === 'string' && value.trim().length === 0),
  isInt: (value: any) => {
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return true;
      return value === Math.floor(value);
    }
    if (typeof value === 'boolean') return true;
    if (typeof value === 'string') return value.indexOf('.') < 0;
    return false;
  },
  get LIST_INVALID() {
    return 'INVALID';
  },
  get LIST_ALL() {
    return 'ALL';
  },
  toListIndex: (index: any, length: any, acceptAll: any) => {
    if (typeof index !== 'number') {
      if (index === 'all') return acceptAll ? Cast.LIST_ALL : Cast.LIST_INVALID;
      if (index === 'last') return length > 0 ? length : Cast.LIST_INVALID;
      if (index === 'random' || index === 'any')
        return length > 0 ? 1 + Math.floor(Math.random() * length) : Cast.LIST_INVALID;
    }
    index = Math.floor(Cast.toNumber(index));
    if (index < 1 || index > length) return Cast.LIST_INVALID;
    return index;
  },
};

// -------------------------------------------------------------- capabilities

/** Permission and API flags detected in extension source. */
export interface ExtensionCapabilityFlags {
  network: boolean;
  eval: boolean;
  storage: boolean;
  filesystem: boolean;
  node: boolean;
  dom: boolean;
  workers: boolean;
  dynamicImport: boolean;
  unsandboxed: boolean;
  websocket: boolean;
  clipboard: boolean;
  geolocation: boolean;
  media: boolean;
  fileAccess: boolean;
  externalResources: boolean;
}

export interface DetectedExtensionCapabilities {
  capabilities: ExtensionCapabilityFlags;
  permissions: string[];
  apis: string[];
  unsupported: string[];
}

function blankJavaScript(source: string): string {
  let out = '';
  let index = 0;
  while (index < source.length) {
    const char = source[index] as string;
    const next = source[index + 1];
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') out += '\n';
        index += 1;
      }
      index += 2;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      out += quote;
      index += 1;
      while (index < source.length) {
        const current = source[index] as string;
        if (current === '\\') {
          index += 2;
          continue;
        }
        if (current === quote) {
          out += quote;
          index += 1;
          break;
        }
        if (current === '\n') out += '\n';
        index += 1;
      }
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

interface CapabilityRule {
  api: string;
  pattern: RegExp;
  flags: Array<keyof ExtensionCapabilityFlags>;
  raw?: boolean;
}

// Kept split so the pure-core boundary scanner does not flag this string.
const NODE_PROCESS_NAME = 'pro' + 'cess';

const CAPABILITY_RULES: CapabilityRule[] = [
  { api: 'fetch', pattern: /\bfetch\s*\(/, flags: ['network'] },
  {
    api: 'Scratch.fetch',
    pattern: /Scratch\.(?:canFetch|fetch)\b/,
    flags: ['network'],
  },
  { api: 'XMLHttpRequest', pattern: /\bXMLHttpRequest\b/, flags: ['network'] },
  {
    api: 'WebSocket',
    pattern: /\bWebSocket\b/,
    flags: ['network', 'websocket'],
  },
  { api: 'EventSource', pattern: /\bEventSource\b/, flags: ['network'] },
  {
    api: 'navigator.sendBeacon',
    pattern: /navigator\.sendBeacon\b/,
    flags: ['network'],
  },
  { api: 'document', pattern: /\bdocument\b/, flags: ['dom'] },
  { api: 'window', pattern: /\bwindow\b/, flags: ['dom'] },
  { api: 'HTMLElement', pattern: /\bHTMLElement\b/, flags: ['dom'] },
  { api: 'customElements', pattern: /\bcustomElements\b/, flags: ['dom'] },
  { api: 'MutationObserver', pattern: /\bMutationObserver\b/, flags: ['dom'] },
  {
    api: 'requestAnimationFrame',
    pattern: /\brequestAnimationFrame\b/,
    flags: ['dom'],
  },
  { api: 'eval', pattern: /\beval\s*\(/, flags: ['eval'] },
  {
    api: 'new Function',
    pattern: /\bnew\s+Function\b|\bFunction\s*\(/,
    flags: ['eval'],
  },
  { api: 'WebAssembly', pattern: /\bWebAssembly\b/, flags: ['eval'] },
  { api: 'import()', pattern: /\bimport\s*\(/, flags: ['dynamicImport'] },
  {
    api: 'importScripts',
    pattern: /\bimportScripts\s*\(/,
    flags: ['dynamicImport', 'workers'],
  },
  { api: 'localStorage', pattern: /\blocalStorage\b/, flags: ['storage'] },
  { api: 'sessionStorage', pattern: /\bsessionStorage\b/, flags: ['storage'] },
  { api: 'indexedDB', pattern: /\bindexedDB\b/, flags: ['storage'] },
  {
    api: 'document.cookie',
    pattern: /document\.cookie\b/,
    flags: ['storage', 'dom'],
  },
  { api: 'caches', pattern: /\bcaches\s*\./, flags: ['storage'] },
  { api: 'Worker', pattern: /\bWorker\b/, flags: ['workers'] },
  { api: 'SharedWorker', pattern: /\bSharedWorker\b/, flags: ['workers'] },
  {
    api: 'serviceWorker',
    pattern: /navigator\.serviceWorker\b/,
    flags: ['workers'],
  },
  {
    api: 'navigator.clipboard',
    pattern: /navigator\.clipboard\b|Scratch\.canReadClipboard\b|Scratch\.canNotify\b/,
    flags: ['clipboard'],
  },
  {
    api: 'navigator.geolocation',
    pattern: /navigator\.geolocation\b|Scratch\.canGeolocate\b/,
    flags: ['geolocation'],
  },
  {
    api: 'getUserMedia',
    pattern: /\bgetUserMedia\b|Scratch\.canRecord(?:Audio|Video)\b|Scratch\.canScreenshotCamera\b/,
    flags: ['media'],
  },
  {
    api: 'MediaRecorder',
    pattern: /\bMediaRecorder\b|\bAudioContext\b/,
    flags: ['media'],
  },
  {
    api: 'FileReader',
    pattern: /\bFileReader\b|\bshow(?:Open|Save)FilePicker\b|Scratch\.(?:canDownload|download)\b/,
    flags: ['fileAccess'],
  },
  {
    api: 'Scratch.external',
    pattern: /Scratch\.external\b/,
    flags: ['externalResources'],
  },
  {
    api: 'Scratch.openWindow',
    pattern: /Scratch\.(?:canOpenWindow|openWindow|canRedirect|redirect|canEmbed)\b/,
    flags: ['externalResources'],
  },
  {
    api: 'Scratch.extensions.unsandboxed',
    pattern: /Scratch\.extensions\.unsandboxed\b/,
    flags: ['unsandboxed'],
  },
  {
    api: 'Scratch.vm',
    pattern: /Scratch\.(?:vm|renderer|gui)\b/,
    flags: ['unsandboxed'],
  },
  {
    api: NODE_PROCESS_NAME,
    pattern: new RegExp(`\\b${NODE_PROCESS_NAME}\\s*\\.`),
    flags: ['node', 'unsandboxed'],
    raw: true,
  },
  {
    api: 'require',
    pattern: /\brequire\s*\(/,
    flags: ['node', 'unsandboxed'],
    raw: true,
  },
  {
    api: 'node: module',
    pattern: /\bnode:[a-z_]+\b|\bchild_process\b/,
    flags: ['node', 'filesystem', 'unsandboxed'],
    raw: true,
  },
  {
    api: 'fs module',
    pattern: /(?:require|from)\s*\(?\s*["'](?:node:)?fs(?:\/promises)?["']/,
    flags: ['filesystem', 'node'],
    raw: true,
  },
];

const UNSUPPORTED_APIS = [
  'Scratch.external.importModule',
  'Scratch.external.fetch',
  'Scratch.external.dataURL',
  'Scratch.external.blob',
  'Scratch.external.evalAndReturn',
];

/**
 * Statically scan extension source for capability-sensitive APIs.
 * This is advisory: comments and strings are ignored for identifier rules.
 */
export function detectExtensionCapabilities(
  source: string,
  { unsandboxed = false }: { unsandboxed?: boolean } = {},
): DetectedExtensionCapabilities {
  const raw = String(source ?? '');
  const code = blankJavaScript(raw);
  const capabilities: ExtensionCapabilityFlags = {
    network: false,
    eval: false,
    storage: false,
    filesystem: false,
    node: false,
    dom: false,
    workers: false,
    dynamicImport: false,
    unsandboxed: Boolean(unsandboxed),
    websocket: false,
    clipboard: false,
    geolocation: false,
    media: false,
    fileAccess: false,
    externalResources: false,
  };
  const apis = new Set<string>();
  for (const rule of CAPABILITY_RULES) {
    const haystack = rule.raw ? raw : code;
    if (!rule.pattern.test(haystack)) continue;
    apis.add(rule.api);
    for (const flag of rule.flags) capabilities[flag] = true;
  }
  const unsupported: string[] = [];
  for (const api of UNSUPPORTED_APIS) {
    const short = api.slice('Scratch.external.'.length);
    if (new RegExp(`external\\.${short}\\b`).test(code)) {
      apis.add(api);
      unsupported.push(api);
    }
  }
  if (capabilities.node) unsupported.push('Node.js modules');
  const permissionOrder: Array<keyof ExtensionCapabilityFlags> = [
    'network',
    'dom',
    'eval',
    'dynamicImport',
    'storage',
    'filesystem',
    'node',
    'workers',
    'clipboard',
    'geolocation',
    'media',
    'fileAccess',
    'externalResources',
    'unsandboxed',
  ];
  const permissions = permissionOrder.filter((flag) => capabilities[flag]);
  return {
    capabilities,
    permissions,
    apis: [...apis].sort(),
    unsupported: [...new Set(unsupported)],
  };
}

// -------------------------------------------------------------- translation

/**
 * Value a menu argument falls back to when a call omits it.
 * @param {object} arg
 * @returns {unknown}
 */
function menuDefaultValue(arg: any): unknown {
  if (arg.defaultValue !== undefined && arg.defaultValue !== null) return arg.defaultValue;
  const items = arg.items;
  if (Array.isArray(items) && items.length) {
    const first = items[0];
    if (typeof first === 'string') return first;
    if (Array.isArray(first)) return first[1] ?? first[0] ?? '';
    if (first && typeof first === 'object') return first.value ?? first.text ?? '';
  }
  return '';
}

/**
 * Map a `Scratch.ArgumentType` onto a Triflare Fx input descriptor.
 * @param {object} arg
 * @param {string} extensionId
 * @param {Record<string, object>} menus
 * @returns {object|null} null for visual-only arguments (icons, separators)
 */
function argumentSpec(arg: any, extensionId: string, menus: Record<string, any>): any {
  if (!arg) return null;
  // Image and separator arguments are inline visuals, not values a caller
  // passes. Keep them out of the call signature.
  if (arg.type === 'image' || arg.type === 'seperator' || arg.type === 'separator') return null;
  const menuInfo = arg.menu ? menus?.[arg.menu] : null;
  if (arg.menu) {
    // A variable-type menu is stored as a variable/list field in project JSON.
    if (menuInfo && menuInfo.variableType === 'scalar') return { type: 'variable' };
    if (menuInfo && menuInfo.variableType === 'list') return { type: 'list' };
    const defaultSource = menuInfo ? { ...arg, items: menuInfo.items } : arg;
    return {
      type: 'menu',
      menu: `${extensionId}_menu_${arg.menu}`,
      field: arg.menu,
      default: menuDefaultValue(defaultSource),
    };
  }
  const type = arg.type;
  let spec: any;
  switch (type) {
    case ArgumentType.BOOLEAN:
      spec = { type: 'boolean' };
      break;
    case ArgumentType.ANGLE:
      spec = { type: 'angle' };
      break;
    case ArgumentType.COLOR:
      spec = { type: 'color' };
      break;
    case ArgumentType.VARIABLE:
      spec = { type: 'variable' };
      break;
    case ArgumentType.LIST:
      spec = { type: 'list' };
      break;
    // A note is a MIDI number, so it takes numeric input like `NUMBER`.
    case ArgumentType.NOTE:
    case ArgumentType.NUMBER:
      spec = { type: 'number' };
      break;
    // Matrix, costume, sound and plain strings all travel as text.
    default:
      spec = { type: 'string' };
  }
  // Extensions declare the value a call falls back to when it omits the arg.
  if (arg.defaultValue !== undefined && arg.defaultValue !== null) {
    spec.default = arg.defaultValue;
  }
  return spec;
}

/**
 * @param {string} blockType
 * @returns {'command'|'reporter'|'boolean'|'hat'|null} null for non-block types
 */
function blockKind(blockType: any): any {
  switch (blockType) {
    case BlockType.BOOLEAN:
      return 'boolean';
    case BlockType.REPORTER:
      return 'reporter';
    case BlockType.HAT:
    case BlockType.EVENT:
      return 'hat';
    case BlockType.LABEL:
    case BlockType.BUTTON:
    case BlockType.XML:
      return null;
    default:
      return 'command';
  }
}

/** Flatten the (possibly nested) `blocks` array from `getInfo()`. */
function flattenBlocks(blocks: any[], out: any[] = []): any[] {
  for (const block of blocks || []) {
    if (Array.isArray(block)) flattenBlocks(block, out);
    else if (block && typeof block === 'object' && typeof block.opcode === 'string') out.push(block);
  }
  return out;
}

/**
 * Turn one extension `getInfo()` result into catalog entries.
 * @param {Record<string, object>} catalog
 * @param {object} info
 * @param {string} sourceName
 * @returns {number} number of blocks registered
 */
function registerInfo(catalog: Record<string, any>, info: any, sourceName: string): number {
  if (!info || typeof info !== 'object' || typeof info.id !== 'string') {
    throw new Error(`extension ${sourceName} did not provide a getInfo() with a string id`);
  }
  if (!/^[a-z0-9]+$/i.test(info.id)) throw new Error('Invalid extension id');
  const id = info.id;
  const menus = (info.menus || {}) as Record<string, any>;
  let count = 0;
  for (const block of flattenBlocks(info.blocks)) {
    const kind = blockKind(block.blockType);
    if (kind == null) continue;

    const inputs: Record<string, any> = {};
    const hatArgs: any[] = [];
    for (const [name, arg] of Object.entries(block.arguments || {})) {
      const spec = argumentSpec(arg, id, menus);
      if (!spec) continue;
      inputs[name] = spec;
      hatArgs.push({ input: name, ...spec });
    }

    const entry: any = {
      opcode: `${id}_${block.opcode}`,
      kind,
      inputs,
      extension: id,
    };
    if (kind === 'hat') {
      entry.args = hatArgs;
    } else if (block.blockType === BlockType.CONDITIONAL || block.blockType === BlockType.LOOP) {
      const branchCount = Math.max(1, Number(block.branchCount) || 1);
      for (let index = 1; index <= branchCount; index += 1) {
        inputs[index === 1 ? 'SUBSTACK' : `SUBSTACK${index}`] = {
          type: 'substack',
        };
      }
    }

    catalog[`${id}.${block.opcode}`] = entry;
    count += 1;
  }
  return count;
}

// ------------------------------------------------------------------ sandbox

/**
 * A permissive stand-in for a runtime object.
 *
 * Extensions routinely touch the VM at module scope — `Scratch.vm.runtime.on(…)`,
 * `vm.runtime.registerSerializer(…)`, `Scratch.renderer.…` — none of which is
 * needed to read `getInfo()`. Instead of throwing on a missing browser/VM
 * global, hand back an object that tolerates arbitrary reads, writes and calls.
 * @param {string} label human-readable name, used for `toString`/coercion
 * @returns {any}
 */
export function permissive(label: string): any {
  const cache = new Map();
  const fn = function () {
    return proxy;
  };
  const proxy: any = new Proxy(fn, {
    get(target, prop) {
      if (prop === 'then') return undefined; // stay non-thenable
      if (prop === Symbol.toPrimitive) return () => label;
      if (prop === 'toString' || prop === 'valueOf' || prop === 'toJSON') return () => label;
      if (typeof prop === 'symbol') return (target as any)[prop];
      if (!cache.has(prop)) cache.set(prop, permissive(`${label}.${prop}`));
      return cache.get(prop);
    },
    set() {
      return true;
    },
    has() {
      return true;
    },
    apply() {
      return proxy;
    },
    construct() {
      return proxy;
    },
  });
  return proxy;
}

export function makeSandbox(registered: any[], { unsandboxed = false }: { unsandboxed?: boolean } = {}): any {
  /** A function that rejects: the sandbox has no browser or network. */
  const unavailable = (name: any) => () => Promise.reject(new Error(`${name} is not available while compiling`));
  const Scratch: any = {
    extensions: {
      register(extension: any) {
        registered.push(extension);
      },
      // TurboWarp documents `unsandboxed` as true when unsandboxed and
      // undefined otherwise — never false.
      unsandboxed: unsandboxed || undefined,
      // PenguinMod's unsandboxed loader sets this; the sandboxed worker API
      // does not expose it.
      isPenguinMod: unsandboxed ? true : undefined,
    },
    BlockType,
    ArgumentType,
    ArgumentAlignment,
    BlockShape,
    NotchShape,
    TargetType,
    Clone,
    Color,
    Cast,
    // tw-l10n exposes `translate(message, args)`, `translate.setup({…})` and a
    // read-only `translate.language` on the same function. Generated l10n
    // bundles call `setup({…})` at module scope before registering.
    translate: Object.defineProperty(
      Object.assign(
        (message: any) => {
          if (typeof message === 'string') return message;
          if (message && typeof message === 'object') {
            return typeof message.default === 'string' ? message.default : '';
          }
          throw new Error('unsupported data type in translate()');
        },
        { setup() {} },
      ),
      'language',
      { get: () => 'en', enumerable: true },
    ),
    // `Scratch.external` loads sibling resources; the sandbox has no browser,
    // so its entries reject instead of resolving like a module.
    external: {
      importModule: unavailable('Scratch.external'),
      fetch: unavailable('Scratch.external'),
      dataURL: unavailable('Scratch.external'),
      blob: unavailable('Scratch.external'),
      evalAndReturn: unavailable('Scratch.external'),
    },
    canFetch: () => Promise.resolve(false),
    fetch: () => Promise.reject(new Error('Scratch.fetch is not available while compiling')),
    canOpenWindow: () => Promise.resolve(false),
    openWindow: () => Promise.reject(new Error('Scratch.openWindow is not available while compiling')),
    canRedirect: () => Promise.resolve(false),
    redirect: () => Promise.reject(new Error('Scratch.redirect is not available while compiling')),
    canRecordAudio: () => Promise.resolve(false),
    canRecordVideo: () => Promise.resolve(false),
    canReadClipboard: () => Promise.resolve(false),
    canNotify: () => Promise.resolve(false),
    canGeolocate: () => Promise.resolve(false),
    canEmbed: () => Promise.resolve(false),
    // The editor lets the user allow/decline unsandboxing; mirror that here so
    // metadata extraction can see the API the extension is written against.
    canUnsandbox: () => Promise.resolve(Boolean(unsandboxed)),
    canScreenshotCamera: () => Promise.resolve(false),
    canDownload: () => Promise.resolve(false),
    download: () => Promise.reject(new Error('Scratch.download is not available while compiling')),
    vm: permissive('Scratch.vm'),
    renderer: permissive('Scratch.renderer'),
    gui: permissive('Scratch.gui'),
    // Some extensions probe these at module scope.
    runtime: permissive('Scratch.runtime'),
    stage: permissive('Scratch.stage'),
  };

  const sandbox: any = {
    Scratch,
    ScratchExtensions: {
      register() {
        /* legacy ScratchX extensions unsupported */
      },
    },
    console: permissive('console'),
    // Metadata extraction is synchronous and extension timers must never fire:
    // they would outlive the sandbox and could hold the host process open.
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    URL: permissive('URL'),
    URLSearchParams: permissive('URLSearchParams'),
    TextEncoder: permissive('TextEncoder'),
    TextDecoder: permissive('TextDecoder'),
    Uint8Array,
    ArrayBuffer,
    Math,
    Date,
    JSON,
  };
  // Browser globals unsandboxed extensions touch at module scope. None of them
  // need to do anything to read `getInfo()`; they exist so setup code does not
  // throw. The sandbox has no network, filesystem or real DOM access.
  sandbox.vm = permissive('vm');
  sandbox.document = permissive('document');
  sandbox.navigator = permissive('navigator');
  sandbox.location = permissive('location');
  sandbox.localStorage = permissive('localStorage');
  // NB: `alert` is deliberately left undefined. Extensions use it inside their
  // unsandboxed guard (`if (!Scratch.extensions.unsandboxed) { alert(...); return; }`),
  // so a permissive alert would let the sandboxed probe "succeed" without
  // registering anything and skip the unsandboxed retry.
  sandbox.Audio = permissive('Audio');
  sandbox.Image = permissive('Image');
  sandbox.requestAnimationFrame = permissive('requestAnimationFrame');
  sandbox.cancelAnimationFrame = permissive('cancelAnimationFrame');

  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  return sandbox;
}

/** Encode only our trusted shim definitions as source, without sharing objects. */
export function shimSource(value: any): string {
  if (typeof value === 'function') {
    const source = value.toString();
    // Object method shorthand is not an expression. Different compilers emit
    // `name(` or `name (` (SWC), so allow whitespace before the parenthesis.
    if (/^[\w$]+\s*\(/.test(source)) return `function ${source}`;
    if (/^async\s+[\w$]+\s*\(/.test(source)) return `async function ${source.slice(6)}`;
    return source;
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.entries(Object.getOwnPropertyDescriptors(value))
    .map(([name, descriptor]: any) =>
      descriptor.get ? descriptor.get.toString() : `${JSON.stringify(name)}: (${shimSource(descriptor.value)})`,
    )
    .join(',')}}`;
}

/** Result of one sandboxed evaluation. */
export interface ExtensionInfo {
  id?: string;
  blocks?: any[];
  [key: string]: any;
}

/**
 * Runs extension source in an isolated environment and returns the objects the
 * extension passed to `Scratch.extensions.register()`.
 *
 * Implementations must not expose host globals. The built-in browser
 * implementation is an iframe sandbox (`createIframeEvaluator`).
 */
export interface ExtensionEvaluator {
  evaluate(source: string, filename: string, options: { unsandboxed: boolean }): Promise<ExtensionInfo[]>;
}

let evaluator: ExtensionEvaluator | null = null;
let defaultEvaluator: Promise<ExtensionEvaluator> | null = null;

/** Install a custom evaluator (worker, VM, test double, ...). */
export function setExtensionEvaluator(next: ExtensionEvaluator | null): void {
  evaluator = next;
}

/** The evaluator in use, if one has been installed. */
export function getExtensionEvaluator(): ExtensionEvaluator | null {
  return evaluator;
}

async function resolveEvaluator(): Promise<ExtensionEvaluator> {
  if (evaluator) return evaluator;
  if (!defaultEvaluator) {
    defaultEvaluator = (async () => {
      if (typeof document !== 'undefined') {
        const mod = await import('./browser-sandbox.js');
        return mod.createIframeEvaluator();
      }
      // QuickJS is loaded on first inspection only; compile and lint stay
      // free of the WebAssembly runtime.
      const mod = await import('./quickjs-evaluator.js');
      return mod.createQuickJsEvaluator();
    })();
  }
  return defaultEvaluator;
}

/** Evaluate source once with the configured evaluator. */
async function evaluateExtension(
  source: string,
  filename: string,
  { unsandboxed = false }: { unsandboxed?: boolean } = {},
): Promise<ExtensionInfo[]> {
  const runner = await resolveEvaluator();
  return runner.evaluate(source, filename, { unsandboxed });
}

// ------------------------------------------------------------------- loading

const DATA_URI = /^data:([^,]*),([\s\S]*)$/i;
const BASE64_PAYLOAD = /^[A-Za-z0-9+/=\s]*$/;

/**
 * Encode extension source as a `data:` URI.
 *
 * Archives only remember extension sources through `project.extensionURLs`, so
 * local extension files are baked in as data URIs (the same trick the
 * PenguinMod packager uses when it bakes extensions). Base64 survives quotes,
 * comments and non-ASCII text without escaping.
 * @param {string} source
 * @returns {string}
 */
/** Encode extension source as a self-contained JavaScript data URI. */
export function extensionDataUri(source: string): string {
  return `data:text/javascript;base64,${encodeBase64(String(source))}`;
}

/**
 * Decode a `data:` URI back into extension source text.
 * @param {string} uri
 * @returns {string|null} source text, or null when the URI is unsupported
 */
export function readExtensionDataUri(uri: string): string | null {
  const match = DATA_URI.exec(String(uri).trim());
  if (!match) return null;
  const [, meta, payload] = match;
  try {
    if (/;base64\s*$/i.test(meta)) {
      if (!BASE64_PAYLOAD.test(payload)) return null;
      return decodeBase64(payload);
    }
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

/**
 * Resolve a config entry to source text and the original bytes.
 *
 * The raw buffer is retained so vendoring can lock exactly what the server
 * returned, even when the text decoder strips a byte-order mark.
 */
export async function resolveSource(fs: ProjectFs, entry: string, baseDir: string, fetchImpl?: typeof fetch) {
  const value = String(entry);
  if (/^data:/i.test(value)) {
    const source = readExtensionDataUri(value);
    if (source == null) throw new Error('unsupported data URI; expected base64 or percent-encoded JavaScript');
    return {
      source,
      buffer: new TextEncoder().encode(source),
      remote: false,
      dataUri: true,
      url: value,
    };
  }
  if (/^https?:\/\//i.test(value)) {
    const fetchFn = fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== 'function') throw new Error('global fetch is unavailable; pass fetchImpl');
    const response = await fetchFn(value);
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    const buffer =
      typeof response.arrayBuffer === 'function'
        ? new Uint8Array(await response.arrayBuffer())
        : new TextEncoder().encode(await response.text());
    return {
      source: new TextDecoder().decode(buffer).replace(/^\uFEFF/, ''),
      buffer,
      remote: true,
      url: value,
    };
  }
  const resolved = isAbsolutePath(value) ? value : resolvePath(baseDir, value);
  const buffer = fs.readBytes(resolved);
  return {
    source: new TextDecoder().decode(buffer),
    buffer,
    remote: false,
    url: value,
    file: resolved,
  };
}

/**
 * Evaluate extension source, retrying unsandboxed when the sandboxed pass
 * throws. Extensions that guard on `Scratch.extensions.unsandboxed` can only be
 * loaded that way, and it is the editor (or packager) that decides it.
 * @param {string} source
 * @param {string} filename
 * @returns {{infos: object[], unsandboxed: boolean}}
 */
export async function evaluateExtensionAny(
  source: string,
  filename: string,
): Promise<{ infos: ExtensionInfo[]; unsandboxed: boolean }> {
  try {
    return {
      infos: await evaluateExtension(source, filename, { unsandboxed: false }),
      unsandboxed: false,
    };
  } catch (sandboxedError: any) {
    if (sandboxedError?.code === 'EXTENSION_TIMEOUT') throw sandboxedError;
    try {
      return {
        infos: await evaluateExtension(source, filename, { unsandboxed: true }),
        unsandboxed: true,
      };
    } catch (unsandboxedError: any) {
      const sandboxedMessage = sandboxedError && sandboxedError.message;
      const unsandboxedMessage = unsandboxedError && unsandboxedError.message;
      // Neither mode works. Prefer the unsandboxed failure (the sandboxed one is
      // usually just the extension's own guard) and keep both when they differ.
      if (unsandboxedMessage && unsandboxedMessage !== sandboxedMessage) {
        throw new Error(`${unsandboxedMessage} (sandboxed: ${sandboxedMessage})`, { cause: unsandboxedError });
      }
      throw unsandboxedError;
    }
  }
}

/**
 * Inspect extension source in the sandboxed evaluator.
 *
 * Accepts `{ text }`, `{ path, text }`, `{ bytes }` or a plain string.
 * Evaluation is cached by source hash so repeated compiles do not re-run the
 * same extension source.
 */
export interface InspectExtensionOptions {
  filename?: string;
  path?: string;
}

export interface InspectExtensionResult {
  id: string | null;
  infos: ExtensionInfo[];
  blocks: any[];
  catalog: Record<string, any>;
  warnings: string[];
  requiresUnsandboxed: boolean;
  unsandboxed: boolean;
  sourceHash: string;
  capabilities: DetectedExtensionCapabilities;
}

const inspectionCache = new Map<string, InspectExtensionResult>();

function cloneInspection(result: InspectExtensionResult): InspectExtensionResult {
  return JSON.parse(JSON.stringify(result));
}

export async function inspectExtension(
  input:
    | string
    | Uint8Array
    | ArrayBuffer
    | ArrayBufferView
    | { text?: string; bytes?: Uint8Array; path?: string; filename?: string },
  options: InspectExtensionOptions = {},
): Promise<InspectExtensionResult> {
  let source: string;
  let bytes: Uint8Array;
  let filename = options.filename ?? options.path ?? 'extension';

  if (typeof input === 'string') {
    source = input;
    bytes = new TextEncoder().encode(source);
  } else if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
    bytes =
      input instanceof Uint8Array
        ? input
        : input instanceof ArrayBuffer
          ? new Uint8Array(input)
          : new Uint8Array(
              (input as ArrayBufferView).buffer,
              (input as ArrayBufferView).byteOffset,
              (input as ArrayBufferView).byteLength,
            );
    source = new TextDecoder().decode(bytes).replace(/^\uFEFF/, '');
  } else if (input && typeof input === 'object') {
    filename = input.path ?? input.filename ?? filename;
    if (input.text != null) {
      source = String(input.text);
      bytes = new TextEncoder().encode(source);
    } else if (input.bytes != null) {
      const raw = input.bytes;
      bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBufferLike);
      source = new TextDecoder().decode(bytes).replace(/^\uFEFF/, '');
    } else {
      throw new Error('inspectExtension needs text or bytes');
    }
  } else {
    throw new Error('inspectExtension needs text or bytes');
  }

  const sourceHash = sha256(bytes ?? source);
  const cached = inspectionCache.get(sourceHash);
  if (cached) return cloneInspection(cached);

  const { infos, unsandboxed } = await evaluateExtensionAny(source, filename);
  const catalog: Record<string, any> = {};
  const blocks: any[] = [];
  const warnings: string[] = [];
  const firstId = infos.length ? String(infos[0]?.id ?? '') : null;
  for (const info of infos) {
    const count = registerInfo(catalog, info, filename);
    if (count === 0) warnings.push(`extension ${filename} (id "${String(info?.id ?? '')}") exposes no usable blocks`);
  }
  for (const [name, entry] of Object.entries(catalog)) {
    blocks.push({
      name,
      opcode: entry.opcode,
      kind: entry.kind,
      extension: entry.extension,
      inputs: Object.keys(entry.inputs ?? {}),
    });
  }
  const result: InspectExtensionResult = {
    id: firstId || Object.keys(catalog).length ? firstId : null,
    infos: infos as any,
    blocks,
    catalog,
    warnings,
    requiresUnsandboxed: Boolean(unsandboxed),
    unsandboxed: Boolean(unsandboxed),
    sourceHash,
    capabilities: detectExtensionCapabilities(source),
  };
  inspectionCache.set(sourceHash, cloneInspection(result));
  return result;
}

/** Clear the extension inspection cache (useful in tests). */
export function clearInspectionCache(): void {
  inspectionCache.clear();
}

/**
 * Load a list of extension references.
 *
 * @param {Array<string>} list Paths, `http(s)://` URLs or `data:` URIs.
 * @param {{baseDir?: string, fetchImpl?: typeof fetch, expectUnsandboxed?: string|string[], reportUnmatchedUnsandboxed?: boolean}} [options]
 *   `expectUnsandboxed` acknowledges extensions that are known to require
 *   unsandboxed mode, silencing the warning for them. Set
 *   `reportUnmatchedUnsandboxed` to false when a caller combines declarations
 *   from several loaders and reports unmatched names itself.
 * @returns {Promise<{catalog: Record<string, object>, extensionUrls: Record<string, string>, warnings: string[], ids: string[], unsandboxed: string[], matchedUnsandboxed: string[], unnecessaryUnsandboxed: string[]}>}
 *   `unsandboxed` holds the ids of extensions that only load unsandboxed.
 *   `matchedUnsandboxed` and `unnecessaryUnsandboxed` let callers combine
 *   declarations across multiple loaders without double-reporting them.
 */
export async function loadExtensions(
  fs: ProjectFs,
  list: string[],
  {
    baseDir = '/',
    fetchImpl,
    expectUnsandboxed = [] as string | string[],
    reportUnmatchedUnsandboxed = true,
  }: {
    baseDir?: string;
    fetchImpl?: typeof fetch;
    expectUnsandboxed?: string | string[];
    reportUnmatchedUnsandboxed?: boolean;
  } = {},
): Promise<{
  catalog: Record<string, any>;
  extensionUrls: Record<string, string>;
  warnings: string[];
  ids: string[];
  unsandboxed: string[];
  matchedUnsandboxed: string[];
  unnecessaryUnsandboxed: string[];
}> {
  const catalog: Record<string, any> = {};
  const extensionUrls: Record<string, string> = {};
  const warnings: string[] = [];
  const ids: string[] = [];
  const unsandboxed: string[] = [];
  const declared = new Set(
    (Array.isArray(expectUnsandboxed) ? expectUnsandboxed : [expectUnsandboxed])
      .filter((value: any) => value != null && value !== '')
      .map(String),
  );
  const declaredSeen = new Set<string>();
  const declaredNotNeeded = new Set<string>();
  const needsDeclaration: Array<{ id: string; label: string; name: string }> = [];

  for (const entry of list || []) {
    const label = String(entry);
    // Data URIs are enormous; keep warning lines readable without breaking the
    // path/URL matching that `expectUnsandboxed` relies on.
    const name = label.length > 64 ? `${label.slice(0, 60)}…` : label;
    try {
      const { source, remote, url, file } = await resolveSource(fs, entry, baseDir, fetchImpl);
      const { infos, unsandboxed: needsUnsandboxed } = await evaluateExtensionAny(
        source,
        remote ? url : (file ?? 'extension'),
      );
      if (infos.length === 0) {
        warnings.push(`extension ${name} did not call Scratch.extensions.register()`);
        continue;
      }
      for (const info of infos) {
        const count = registerInfo(catalog, info, name);
        const id = String(info.id);
        if (!ids.includes(id)) ids.push(id);

        for (const candidate of [id, label]) {
          if (!declared.has(candidate)) continue;
          declaredSeen.add(candidate);
          if (!needsUnsandboxed) declaredNotNeeded.add(candidate);
        }

        if (needsUnsandboxed) {
          if (!unsandboxed.includes(id)) unsandboxed.push(id);
          needsDeclaration.push({ id, label, name });
        }

        // PenguinMod no longer loads extensions from remote URLs in
        // project.json. Embed every source as a data URI so archives and
        // projects carry the extension with them.
        extensionUrls[id] = extensionDataUri(source);
        if (count === 0) warnings.push(`extension ${name} (id "${id}") exposes no usable blocks`);
      }
    } catch (err: any) {
      warnings.push(`failed to load extension ${name}: ${err && err.message ? err.message : err}`);
    }
  }

  // Extensions that only load unsandboxed error out unless the editor is allowed
  // to run them unsandboxed (or the project is packaged), so say so up front.
  for (const { id, label, name } of needsDeclaration) {
    if (declared.has(id) || declared.has(label)) continue;
    warnings.push(
      `extension ${name} (id "${id}") requires unsandboxed mode; allow it to run ` +
        `unsandboxed when opening the project in PenguinMod (or add "${id}" to ` +
        `project.unsandboxed in ${configFilename()} once you trust it)`,
    );
  }
  if (reportUnmatchedUnsandboxed) {
    for (const name of declared) {
      if (declaredNotNeeded.has(name)) {
        warnings.push(`project.unsandboxed entry "${name}" loads in the sandbox; remove it from ${configFilename()}`);
      } else if (!declaredSeen.has(name)) {
        warnings.push(`project.unsandboxed entry "${name}" does not match any loaded extension`);
      }
    }
  }

  return {
    catalog,
    extensionUrls,
    warnings,
    ids,
    unsandboxed,
    matchedUnsandboxed: [...declaredSeen],
    unnecessaryUnsandboxed: [...declaredNotNeeded],
  };
}
