/**
 * Generate `src/builtin-catalog.ts` from the vendored PenguinMod VM.
 *
 * Every built-in extension is loaded in a headless VM (with the small browser
 * stand-ins extensions touch at module scope) and its `getInfo()` block list is
 * converted into Fx catalog entries. Run `npm run build` first so
 * `dist/runtime/node/vm.js` exists, then run:
 *
 *   node scripts/build-builtin-catalog.mjs
 *
 * The generated file is committed, so ordinary builds do not need this step.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vmModulePath = path.join(root, 'dist', 'runtime', 'node', 'vm.js');
if (!fs.existsSync(vmModulePath)) {
  throw new Error('Run `npm run build` before generating the built-in catalog');
}
const { createVm } = await import(vmModulePath);
process.on('unhandledRejection', () => {});

const idsSource = fs.readFileSync(path.join(root, 'src', 'builtin-extensions.ts'), 'utf8');
const ids = [...idsSource.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fake(label) {
  const cache = new Map();
  let proxy;
  const fn = function () {
    return proxy;
  };
  proxy = new Proxy(fn, {
    get(target, prop) {
      if (prop === 'then') return undefined;
      if (prop === Symbol.toPrimitive) return () => label;
      if (prop === 'toString' || prop === 'valueOf' || prop === 'toJSON') return () => label;
      if (typeof prop === 'symbol') return target[prop];
      if (!cache.has(prop)) cache.set(prop, fake(`${label}.${String(prop)}`));
      return cache.get(prop);
    },
    set(target, prop, value) {
      target[prop] = value;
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

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    style: {},
    className: '',
    innerHTML: '',
    textContent: '',
    children: [],
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(child) {
      this.children.push(child);
      return child;
    },
    prepend(child) {
      this.children.unshift(child);
      return child;
    },
    insertBefore(child) {
      this.children.unshift(child);
      return child;
    },
    remove() {},
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    click() {},
    focus() {},
    removeChild() {},
    getContext() {
      return fake('ctx');
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getBoundingClientRect() {
      return {
        left: 0,
        top: 0,
        width: 100,
        height: 100,
        right: 100,
        bottom: 100,
      };
    },
    parentElement: null,
    ownerDocument: null,
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() {
        return false;
      },
    },
  };
  el.parentElement = el;
  el.ownerDocument = globalThis.document;
  return el;
}

globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.alert = () => {};
globalThis.MutationObserver = class {
  observe() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
};
globalThis.AudioContext = function () {
  return fake('audioContext');
};
globalThis.OfflineAudioContext = globalThis.AudioContext;
globalThis.Audio =
  globalThis.Audio ||
  class {
    play() {
      return Promise.resolve();
    }
    pause() {}
  };

const SKIP_ARG_TYPES = new Set(['image', 'seperator', 'separator']);

function menuDefault(arg) {
  if (arg.defaultValue !== undefined && arg.defaultValue !== null) return arg.defaultValue;
  const first = arg.firstItem;
  if (typeof first === 'string') return first;
  if (Array.isArray(first)) return first[1] ?? first[0] ?? '';
  if (first && typeof first === 'object') return first.value ?? first.text ?? '';
  return '';
}

function argumentSpec(arg, extensionId) {
  if (!arg || SKIP_ARG_TYPES.has(arg.type)) return null;
  if (arg.menu) {
    if (arg.variableType === 'scalar') return { type: 'variable' };
    if (arg.variableType === 'list') return { type: 'list' };
    if (arg.variableType === 'broadcast_msg') return { type: 'string', default: menuDefault(arg) };
    return {
      type: 'menu',
      menu: `${extensionId}_menu_${arg.menu}`,
      field: arg.menu,
      default: menuDefault(arg),
    };
  }
  let type;
  switch (arg.type) {
    case 'Boolean':
      type = 'boolean';
      break;
    case 'angle':
      type = 'angle';
      break;
    case 'color':
      type = 'color';
      break;
    case 'number':
    case 'note':
      type = 'number';
      break;
    default:
      type = 'string';
  }
  const spec = { type };
  if (arg.defaultValue !== undefined && arg.defaultValue !== null) spec.default = arg.defaultValue;
  return spec;
}

function blockKind(blockType) {
  switch (blockType) {
    case 'Boolean':
    case 'boolean':
      return 'boolean';
    case 'reporter':
      return 'reporter';
    case 'hat':
    case 'event':
      return 'hat';
    case 'command':
    case 'conditional':
    case 'loop':
      return 'command';
    default:
      return null;
  }
}

const vm = createVm({});
const doc = globalThis.document;
if (doc) {
  doc.createElement = (tag) => makeElement(tag);
  doc.body = makeElement('body');
  doc.head = makeElement('head');
  doc.documentElement = makeElement('html');
  doc.getElementById = () => makeElement('div');
  doc.getElementsByTagName = () => [];
  doc.querySelector = () => null;
  doc.querySelectorAll = () => [];
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  doc.body.parentElement = doc.documentElement;
}
const renderer = vm.runtime.renderer;
if (renderer) {
  renderer._drawThese = renderer._drawThese || (() => {});
  renderer._gl = fake('gl');
  renderer.canvas = {
    width: 480,
    height: 360,
    getContext() {
      return fake('gl');
    },
    parentElement: makeElement('div'),
  };
  renderer._allDrawables = new Proxy(
    {},
    {
      get(target, prop) {
        if (!(prop in target)) target[prop] = { __proto__: {} };
        return target[prop];
      },
    },
  );
  renderer._allSkins = renderer._allSkins || {};
  renderer.exports = { SVGRenderer: { DOMPurify: { sanitize: (s) => s } } };
  renderer.addOverlay = () => {};
  renderer.removeOverlay = () => {};
  renderer.getNativeSize = () => [480, 360];
  renderer.requestSnapshot = (callback) => callback && callback('');
  renderer.updateDrawableProperties = () => {};
  for (const name of [
    'bindFramebuffer',
    'setFramebuffer',
    'drawArrays',
    'drawElements',
    'clear',
    'enable',
    'disable',
    'blendFunc',
    'viewport',
    'scissor',
    'useProgram',
    'uniform1i',
    'uniform2f',
    'uniformMatrix4fv',
  ])
    renderer[name] = () => {};
}

const entries = [];
const failed = [];

for (const id of ids) {
  try {
    vm.extensionManager.loadExtensionIdSync(id);
    let category = null;
    for (let i = 0; i < 300; i += 1) {
      await sleep(10);
      category = vm.runtime._blockInfo.find((item) => item.id === id);
      if (category) break;
    }
    if (!category) {
      failed.push(`${id}: no block info`);
      continue;
    }
    for (const block of category.blocks) {
      const info = block.info;
      if (!info || typeof info.opcode !== 'string') continue;
      const kind = blockKind(info.blockType);
      if (kind == null) continue;
      const inputs = {};
      for (const [name, arg] of Object.entries(info.arguments || {})) {
        const spec = argumentSpec(arg, id);
        if (spec) inputs[name] = spec;
      }
      const entry = {
        opcode: `${id}_${info.opcode}`,
        kind,
        extension: id,
        inputs,
      };
      if (kind === 'hat') {
        entry.args = [];
        for (const [name, arg] of Object.entries(info.arguments || {})) {
          const spec = argumentSpec(arg, id);
          if (spec) entry.args.push({ input: name, ...spec });
        }
      } else if (info.blockType === 'conditional' || info.blockType === 'loop') {
        const branchCount = Math.max(1, Number(info.branchCount) || 1);
        for (let index = 1; index <= branchCount; index += 1)
          inputs[index === 1 ? 'SUBSTACK' : `SUBSTACK${index}`] = {
            type: 'substack',
          };
      }
      entries.push([`${id}.${info.opcode}`, entry]);
    }
  } catch (error) {
    failed.push(`${id}: ${error?.message ?? String(error)}`);
  }
}

const lines = entries.map(([name, entry]) => `  ${JSON.stringify(name)}: ${JSON.stringify(entry)},`);
const content = `// Generated by scripts/build-builtin-catalog.mjs from the vendored PenguinMod VM. Do not edit.
import type { Catalog } from "./types.js";

export const BUILTIN_CATALOG: Catalog = {
${lines.join('\n')}
};
`;
fs.writeFileSync(path.join(root, 'src', 'builtin-catalog.ts'), content);
console.log(
  `built-in catalog: ${entries.length} blocks from ${ids.length} extensions` +
    (failed.length ? ` (${failed.length} failed: ${failed.join('; ')})` : ''),
);
process.exit(failed.length ? 1 : 0);
