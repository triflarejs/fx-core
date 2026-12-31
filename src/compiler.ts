/**
 * Triflare Fx compiler: AST -> Scratch 3 / PenguinMod project JSON.
 *
 * The compiler is deliberately catalog-driven: every `category.block(...)` is
 * resolved through `catalog.js`, so adding a new block is a data change rather
 * than a code change.
 */
import { CATALOG, LIST_OPS, extensionForOpcode } from './catalog.js';
import { CompileError } from './errors.js';
import { configComment } from './config-comment.js';
import { optionalFeatureForExtension } from './feature-registry.js';
import { COMMENT_HEIGHT, COMMENT_WIDTH, layoutTarget } from './layout.js';
import { md5hex, imageSize, wavInfo, detectFormat } from './sb3.js';
import { createSourceMap, recordBlockLocation, type SourceMap } from './source-map.js';
import { nowMs } from './timing.js';
import { sha256 } from './sha256.js';
import { projectRelativePath } from './project-files.js';
import type {
  Catalog,
  CatalogEntry,
  CatalogInputSpec,
  Node,
  ProjectBlock,
  ProjectConfig,
  ProjectJson,
  ProjectTarget,
} from './types.js';

const HAT_ALIASES: Record<string, string> = {
  greenFlag: 'events.greenFlag',
  keyPressed: 'events.keyPressed',
  spriteClicked: 'events.spriteClicked',
  thisSpriteClicked: 'events.spriteClicked',
  stageClicked: 'events.stageClicked',
  cloneStart: 'events.cloneStart',
  startAsClone: 'events.cloneStart',
  broadcast: 'events.broadcastReceived',
  broadcastReceived: 'events.broadcastReceived',
  backdropSwitchesTo: 'events.backdropSwitchesTo',
  loudnessGreaterThan: 'events.loudnessGreaterThan',
  timerGreaterThan: 'events.timerGreaterThan',
  whenTouching: 'events.whenTouching',
};

// `dataFormat` values Scratch 3 can load (see the `VM.Costume` / `VM.Sound`
// types). Anything else is still written through, but may not load.
const COSTUME_FORMATS = new Set(['svg', 'png', 'jpg']);
const SOUND_FORMATS = new Set(['wav', 'mp3']);
const ROTATION_STYLES = new Set(['all around', 'left-right', "don't rotate"]);

const NUMBER_TYPES: Record<string, number> = {
  number: 4,
  positive: 5,
  whole: 6,
  integer: 7,
};

// Opcodes whose block ends the stack: scratch-blocks gives them "shape_end"
// (no next-statement connection), so nothing can be serialized below them. The
// editor dereferences that missing connection while reading a following
// `<next>` element, which aborts the whole workspace update — so the compiler
// must refuse to emit statements after one.
const TERMINAL_OPCODES = new Set([
  'procedures_return',
  'control_delete_this_clone',
  'control_exitLoop',
  'control_continueLoop',
]);

/** @param {unknown} value */
function normalizeColor(value: unknown): string {
  const s = String(value).trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  if (/^[0-9a-f]{6}$/.test(s)) return `#${s}`;
  return '#000000';
}

function blankSvg(width: number, height: number, fill = false): string {
  const rect = fill ? `<rect width="${width}" height="${height}" fill="#ffffff"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${rect}</svg>`;
}

/** Short stable hash used inside generated IDs. */
function idHash(value: string, length = 8): string {
  return sha256(value).slice(0, length);
}

function randomSuffix(): string {
  return Math.floor(Math.random() * 0x1000000)
    .toString(16)
    .padStart(6, '0');
}

interface VarInfo {
  kind: string;
  id?: string;
  name?: string;
  cloud?: boolean;
  value?: any;
  loc?: any;
  param?: any;
  [key: string]: any;
}

interface FunctionInfo {
  name: string;
  params: Node[];
  argIds: string[];
  proccode: string;
  returns: boolean;
  warp: boolean;
  decl: Node;
  loc: any;
  definitionId: string | null;
  [key: string]: any;
}

class Context {
  compiler: Compiler;
  target: ProjectTarget;
  isStage: boolean;
  vars: Map<string, VarInfo>;
  lists: Map<string, VarInfo>;
  funcs: Map<string, FunctionInfo>;
  paramScopes: Map<string, any>[];
  bodyItems: Node[] = [];
  targetName = '';
  sprite?: Node;
  defaultHelper: string | null = null;

  constructor(compiler: Compiler, target: ProjectTarget, isStage: boolean) {
    this.compiler = compiler;
    this.target = target;
    this.isStage = isStage;
    this.vars = new Map();
    this.lists = new Map();
    this.funcs = new Map();
    this.paramScopes = [];
  }

  resolveValue(name: string): VarInfo | null {
    for (let i = this.paramScopes.length - 1; i >= 0; i--) {
      const scope = this.paramScopes[i];
      if (scope.has(name)) return { kind: 'param', param: scope.get(name) };
    }
    if (this.vars.has(name)) return { ...(this.vars.get(name) as VarInfo), kind: 'var' };
    if (this.lists.has(name)) return { ...(this.lists.get(name) as VarInfo), kind: 'list' };
    const global = this.compiler.globals.get(name);
    if (global) {
      if (!this.isStage) this.compiler.recordGlobalDependency(String(global.kind), name);
      return { ...global, kind: global.kind };
    }
    return null;
  }

  resolveList(name: string): VarInfo | null {
    if (this.lists.has(name)) return this.lists.get(name) as VarInfo;
    const global = this.compiler.globals.get(name);
    if (global && global.kind === 'list') {
      if (!this.isStage) this.compiler.recordGlobalDependency('list', name);
      return global;
    }
    return null;
  }
}

export interface CompilerOptions {
  /** Normalized `fx.yaml`/`fx.yml` project config. */
  project?: ProjectConfig;
  /** Resolve an asset path to its bytes. */
  loadAsset?: (path: string, loc?: any) => Uint8Array;
  /** Extra/overriding catalog entries. */
  catalog?: Catalog;
  /** Extension id -> URL. */
  extensionUrls?: Record<string, string>;
  /** Extension ids configured without a URL map. */
  configuredExtensions?: string[];
  /** Compile run-only blocks instead of dropping them. */
  runMode?: boolean;
  file?: string;
  /** Use deterministic ids. Defaults to true. False gives random ids. */
  stableIds?: boolean;
  /** Internal timing callback used by compileProject. */
  recordTiming?: (stage: string, durationMs: number, target?: string) => void;
  /** Internal seed so one random broadcast ID is shared across targets. */
  seedBroadcasts?: Record<string, string>;
}

/** Serializable interface of one global variable or list. */
export interface GlobalInterfaceEntry {
  kind: 'var' | 'list';
  id: string;
  name: string;
  value: any;
  cloud?: boolean;
}

/** One asset path a target reads during compilation. */
export interface AssetDependency {
  file: string | null;
  path: string;
  hash: string;
}

export interface TargetBroadcast {
  name: string;
  id: string;
}

export type CompileTargetSpec = { kind: 'stage' } | { kind: 'sprite'; sprite: Node };

/** The complete output of compiling one stage or one merged sprite. */
export interface CompiledTargetResult {
  kind: 'stage' | 'sprite';
  name: string;
  target: ProjectTarget;
  assets: Map<string, Uint8Array>;
  sourceMap: SourceMap;
  globals: GlobalInterfaceEntry[];
  broadcasts: TargetBroadcast[];
  monitors: any[];
  warnings: string[];
  requiredExtensions: string[];
  extensionsUsed: string[];
  globalDependencies: string[];
  assetDependencies: AssetDependency[];
}

interface CatalogMetadata {
  opcodeExtensions: Map<string, string>;
  dynamicNextOpcodes: Set<string>;
  runOnlyOpcodes: Set<string>;
}

// One merged catalog and one metadata set are shared by every target compiler
// in a project. Layout also caches its measurements by catalog identity.
const mergedCatalogCache = new WeakMap<Catalog, Catalog>();
const catalogMetadataCache = new WeakMap<Catalog, CatalogMetadata>();

export class Compiler {
  projectConfig: ProjectConfig;
  loadAsset: ((path: string, loc?: any) => Uint8Array) | null;
  catalog: Catalog;
  extensionUrls: Record<string, string>;
  configuredExtensions: Set<string>;
  runMode: boolean;
  requiredExtensions: Map<string, any>;
  file: string;
  warnings: string[];
  opcodeExtensions: Map<string, string>;
  dynamicNextOpcodes: Set<string>;
  runOnlyOpcodes: Set<string>;
  assets: Map<string, Uint8Array>;
  monitors: any[];
  globals: Map<string, VarInfo>;
  broadcasts: Map<string, string>;
  usedBroadcastNames: Set<string>;
  stableIds: boolean;
  targetScope: string;
  targetScopeToken: string;
  idCounters: Map<string, number>;
  globalDependencies: Set<string>;
  assetDependencyMap: Map<string, AssetDependency>;
  sourceMap: SourceMap;
  currentLoc: any;
  deferScopes: Node[][][];
  tempCounter: number;
  recordTiming: ((stage: string, durationMs: number, target?: string) => void) | null;
  ctx!: Context;
  stageContext!: Context;
  stageCtx!: Context;

  constructor({
    project,
    loadAsset,
    catalog,
    extensionUrls = {},
    configuredExtensions = [],
    runMode = false,
    file = '<input>',
    stableIds = true,
    recordTiming = undefined,
    seedBroadcasts = undefined,
  }: CompilerOptions = {}) {
    this.projectConfig = project || {};
    this.loadAsset = loadAsset || null;
    if (catalog && Object.keys(catalog).length > 0) {
      const cached = mergedCatalogCache.get(catalog);
      if (cached) {
        this.catalog = cached;
      } else {
        this.catalog = { ...CATALOG, ...catalog };
        mergedCatalogCache.set(catalog, this.catalog);
      }
    } else {
      this.catalog = CATALOG;
    }
    this.extensionUrls = extensionUrls;
    this.configuredExtensions = new Set(configuredExtensions.map(String));
    this.runMode = Boolean(runMode);
    this.requiredExtensions = new Map();
    this.file = file;
    /** @type {string[]} Non-fatal problems worth surfacing to the user. */
    this.warnings = [];

    // Derived catalog data is cached by catalog identity so compiling one
    // target at a time does not rescan the catalog for every sprite.
    let metadata = catalogMetadataCache.get(this.catalog);
    if (!metadata) {
      const opcodeExtensions = new Map<string, string>();
      const dynamicNextOpcodes = new Set<string>();
      const runOnlyOpcodes = new Set<string>();
      for (const entry of Object.values(this.catalog)) {
        if (entry && entry.extension && entry.opcode) opcodeExtensions.set(entry.opcode, entry.extension);
        if (entry && entry.dynamicNext && entry.opcode) dynamicNextOpcodes.add(entry.opcode);
        if (entry && entry.runOnly && entry.opcode) runOnlyOpcodes.add(entry.opcode);
      }
      metadata = { opcodeExtensions, dynamicNextOpcodes, runOnlyOpcodes };
      catalogMetadataCache.set(this.catalog, metadata);
    }
    this.opcodeExtensions = metadata.opcodeExtensions;
    this.dynamicNextOpcodes = metadata.dynamicNextOpcodes;
    this.runOnlyOpcodes = metadata.runOnlyOpcodes;

    this.assets = new Map(); // md5ext -> Uint8Array
    this.monitors = [];
    this.globals = new Map(); // name -> {kind:'var'|'list', id, name, cloud?, value?}
    this.broadcasts = new Map(seedBroadcasts ? Object.entries(seedBroadcasts) : []); // name -> id
    this.usedBroadcastNames = new Set();
    this.stableIds = stableIds !== false;
    this.targetScope = 'stage';
    this.targetScopeToken = idHash('stage', 12);
    this.idCounters = new Map();
    this.globalDependencies = new Set();
    this.assetDependencyMap = new Map();
    this.sourceMap = createSourceMap();
    this.currentLoc = null;
    this.deferScopes = [];
    this.tempCounter = 0;
    this.recordTiming = recordTiming ?? null;
  }

  private timed<T>(stage: string, run: () => T, target?: string): T {
    if (!this.recordTiming) return run();
    const start = nowMs();
    try {
      return run();
    } finally {
      this.recordTiming(stage, nowMs() - start, target);
    }
  }

  // ------------------------------------------------------------- utilities

  private timingTarget(ctx: Context): string {
    return ctx.isStage ? 'stage' : `sprite:${ctx.target.name}`;
  }

  /** Set the ID namespace and optionally reset its counter. */
  setTargetScope(scope: string, resetCounter = false): void {
    this.targetScope = scope;
    this.targetScopeToken = idHash(scope, 12);
    if (resetCounter) this.idCounters.set(scope, 0);
  }

  /** Per-target id source. Stable by default; random when asked. */
  uid(prefix = 'b'): string {
    const scope = this.targetScope || 'stage';
    const counter = (this.idCounters.get(scope) ?? 0) + 1;
    this.idCounters.set(scope, counter);
    if (this.stableIds) return `${prefix}_${this.targetScopeToken}_${counter.toString(36)}`;
    return `${prefix}_${this.targetScopeToken}_${counter.toString(36)}_${randomSuffix()}`;
  }

  /** Record one global symbol read by a non-stage target. */
  recordGlobalDependency(kind: string, name: string): void {
    this.globalDependencies.add(`${kind}:${name}`);
  }

  fail(message: string, loc?: any): never {
    throw new CompileError(message, {
      file: (loc && loc.file) || this.file,
      line: loc && loc.line,
      column: loc && loc.column,
    });
  }

  /** Human-readable source location for a duplicate declaration. */
  where(loc: any): string | null {
    if (!loc || !loc.file) return null;
    return loc.line != null ? `${loc.file}:${loc.line}` : loc.file;
  }

  /** Variable/list IDs depend on scope, kind and name, not declaration order. */
  newVarId(scope = this.targetScope, kind = 'var', name = ''): string {
    const token = idHash(`${scope}\0${kind}\0${name}`, 12);
    return this.stableIds ? `v_${token}` : `v_${token}_${randomSuffix()}`;
  }

  registerAsset(buffer: Uint8Array, format: string): { assetId: string; md5ext: string; dataFormat: string } {
    const assetId = md5hex(buffer);
    const md5ext = `${assetId}.${format}`;
    if (!this.assets.has(md5ext)) this.assets.set(md5ext, buffer);
    return { assetId, md5ext, dataFormat: format };
  }

  declareGlobal(kind: string, name: string, extra: Record<string, unknown> = {}): VarInfo {
    const id = this.newVarId('stage', kind, name);
    const info = { kind, id, name, ...extra };
    this.globals.set(name, info);
    return info;
  }

  broadcast(name: string): string {
    const clean = String(name);
    this.usedBroadcastNames.add(clean);
    if (!this.broadcasts.has(clean)) {
      const token = idHash(`broadcast\0${clean}`, 16);
      this.broadcasts.set(clean, this.stableIds ? `bc_${token}` : `bc_${token}_${randomSuffix()}`);
    }
    return this.broadcasts.get(clean) as string;
  }

  // --------------------------------------------------------------- entry

  /** Convert the current global table to a deterministic serializable list. */
  private globalInterfaceEntries(): GlobalInterfaceEntry[] {
    return [...this.globals.values()]
      .map((info) => ({
        kind: (info.kind === 'list' ? 'list' : 'var') as 'var' | 'list',
        id: String(info.id),
        name: String(info.name),
        value: info.kind === 'list' ? (Array.isArray(info.value) ? [...info.value] : []) : (info.value ?? 0),
        cloud: Boolean(info.cloud),
      }))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  }

  /** Extension IDs touched by one target's blocks and required features. */
  private extensionsForTarget(target: ProjectTarget): string[] {
    const extensions = new Set<string>();
    for (const block of Object.values(target.blocks)) {
      if (this.runOnlyOpcodes.has(block.opcode) || block.opcode === 'fxRun_discard') continue;
      const ext = this.opcodeExtensions.get(block.opcode) || extensionForOpcode(block.opcode);
      if (ext) extensions.add(ext);
    }
    for (const id of this.requiredExtensions.keys()) extensions.add(id);
    return [...extensions].sort();
  }

  /**
   * Emit standalone comments that belong to one target.
   * Stage receives unmatched comments and explicit stage comments.
   */
  emitStandaloneCommentsForTarget(ast: Node, ctx: Context): void {
    const standalone = ast.standaloneComments || [];
    if (standalone.length === 0) return;
    const spriteNames = new Set((ast.sprites ?? []).map((sprite: any) => String(sprite.name)));
    for (const comment of standalone) {
      const targetName = comment.target != null ? String(comment.target) : null;
      if (ctx.isStage) {
        const belongsToSprite = !comment.stage && targetName != null && spriteNames.has(targetName);
        if (!belongsToSprite) this.addWorkspaceComment(ctx, comment.text);
      } else if (!comment.stage && targetName === ctx.target.name) {
        this.addWorkspaceComment(ctx, comment.text);
      }
    }
  }

  /**
   * Compile one stage or one fully merged sprite using the existing project
   * extension set. Project-level assembly runs separately.
   */
  compileTarget(ast: Node, spec: CompileTargetSpec, globalsInput: GlobalInterfaceEntry[] = []): CompiledTargetResult {
    return this.compileTargetUnit(ast, spec, globalsInput, true);
  }

  private compileTargetUnit(
    ast: Node,
    spec: CompileTargetSpec,
    globalsInput: GlobalInterfaceEntry[],
    resetBroadcasts: boolean,
  ): CompiledTargetResult {
    const isStage = spec.kind === 'stage';
    const targetName = isStage ? 'Stage' : String(spec.sprite.name);
    const timingName = isStage ? 'stage' : `sprite:${targetName}`;
    const scope = isStage ? 'stage' : `sprite:${targetName}`;

    this.setTargetScope(scope, true);
    this.tempCounter = 0;
    this.deferScopes = [];
    this.sourceMap = createSourceMap();
    this.currentLoc = null;
    this.requiredExtensions = new Map();
    this.warnings = [];
    this.assets = new Map();
    this.monitors = [];
    this.globals = new Map();
    this.globalDependencies = new Set();
    this.assetDependencyMap = new Map();
    this.usedBroadcastNames = new Set();
    if (resetBroadcasts) this.broadcasts = new Map();

    let ctx: Context;
    if (isStage) {
      ctx = this.timed(
        'declarations',
        () => {
          const stageItems = [...(ast.stage ? ast.stage.body : []), ...ast.topItems];
          this.stageContext = new Context(this, this.makeTarget(null, true), true);
          this.stageCtx = this.buildTargetContext(this.stageContext, stageItems, 'Stage');
          return this.stageCtx;
        },
        timingName,
      );
    } else {
      for (const entry of globalsInput) {
        this.globals.set(entry.name, {
          kind: entry.kind,
          id: entry.id,
          name: entry.name,
          value: entry.value,
          cloud: Boolean(entry.cloud),
        });
      }
      ctx = this.timed(
        'declarations',
        () => {
          const target = this.makeTarget(targetName, false);
          const built = this.buildTargetContext(new Context(this, target, false), spec.sprite.body, targetName);
          built.sprite = spec.sprite;
          return built;
        },
        timingName,
      );
    }

    this.ctx = ctx;
    this.timed('scripts', () => this.emitTargetScripts(ctx), timingName);
    this.timed('mutations', () => this.applyDynamicNextMutations(ctx), timingName);
    this.timed(
      'comments',
      () => {
        this.emitStandaloneCommentsForTarget(ast, ctx);
        if (isStage) {
          const configText = configComment(this.projectConfig);
          if (configText) this.addWorkspaceComment(ctx, configText, { width: 350, height: 170 });
        }
      },
      timingName,
    );
    this.timed('layout', () => layoutTarget(ctx.target, this.catalog), timingName);
    this.validateRequiredExtensions();

    return {
      kind: isStage ? 'stage' : 'sprite',
      name: isStage ? 'Stage' : targetName,
      target: ctx.target,
      assets: this.assets,
      sourceMap: this.sourceMap,
      globals: isStage ? this.globalInterfaceEntries() : [],
      broadcasts: [...this.usedBroadcastNames].sort().map((name) => ({ name, id: this.broadcast(name) })),
      monitors: [...this.monitors],
      warnings: [...this.warnings],
      requiredExtensions: [...this.requiredExtensions.keys()].sort(),
      extensionsUsed: this.extensionsForTarget(ctx.target),
      globalDependencies: [...this.globalDependencies].sort(),
      assetDependencies: [...this.assetDependencyMap.values()].sort((left, right) =>
        `${left.file ?? ''}\0${left.path}` < `${right.file ?? ''}\0${right.path}` ? -1 : 1,
      ),
    };
  }

  /**
   * Compile a whole merged project through the same target path as the cache.
   * @param ast Program node
   */
  compile(ast: Node): {
    project: ProjectJson;
    assets: Map<string, Uint8Array>;
    sourceMap: SourceMap;
  } {
    this.broadcasts = new Map();
    const results: CompiledTargetResult[] = [];
    const stage = this.compileTargetUnit(ast, { kind: 'stage' }, [], false);
    results.push(stage);
    for (const sprite of ast.sprites) {
      results.push(this.compileTargetUnit(ast, { kind: 'sprite', sprite }, stage.globals, false));
    }
    const warnings = results.flatMap((result) => result.warnings);
    const assembled = this.timed('assemble', () => this.assembleCompiledProject(results), undefined);
    this.warnings = warnings;
    this.assets = assembled.assets;
    this.sourceMap = assembled.sourceMap;
    return assembled;
  }

  /**
   * Give every block with a dynamic next-statement connection the mutation the
   * editor itself stores for it.
   *
   * PenguinMod's `control_forever` starts out without a next-statement
   * connection: `Blockly.Blocks.control_forever.init` calls
   * `setNextStatement(false)`, and only `domToMutation` (fed by
   * `<mutation hasbreak="true">`, the nub the editor adds once a block sits
   * below the loop) calls `setNextStatement(true, 'normal')`. A loop with
   * blocks stacked under it but no such mutation makes the editor read
   * `nextConnection.isConnected()` on null while handling the following
   * `<next>` element, which aborts the entire workspace update.
   */
  applyDynamicNextMutations(ctx: Context): void {
    if (this.dynamicNextOpcodes.size === 0) return;
    for (const block of Object.values(ctx.target.blocks)) {
      if (!this.dynamicNextOpcodes.has(block.opcode)) continue;
      block.mutation = {
        tagName: 'mutation',
        hasbreak: Boolean(block.next),
        children: [],
      };
    }
  }

  makeTarget(name: string | null, isStage: boolean): ProjectTarget {
    return {
      isStage,
      name: isStage ? 'Stage' : (name ?? ''),
      variables: {},
      lists: {},
      broadcasts: {},
      blocks: {},
      comments: {},
      costumes: [],
      sounds: [],
      volume: 100,
      layerOrder: 0,
      currentCostume: 0,
      visible: true,
      x: 0,
      y: 0,
      size: 100,
      direction: 90,
      draggable: false,
      rotationStyle: 'all around',
    };
  }

  buildTargetContext(ctx: Context, items: Node[], targetName: string): Context {
    ctx.bodyItems = items;
    ctx.targetName = targetName;
    // ---- pass 1: declarations (hoisted) ------------------------------
    for (const item of items) {
      if (item.type === 'PropertyDecl') continue;
      if (item.type === 'VarDecl') {
        this.declareTargetVar(ctx, item);
      } else if (item.type === 'ListDecl') {
        this.declareTargetList(ctx, item);
      } else if (item.type === 'FunctionDecl') {
        this.declareFunction(ctx, item);
      }
    }

    // ---- costumes / sounds -------------------------------------------
    // Apply these first so `costume:` can look up a costume by name.
    for (const item of items) {
      if (item.type !== 'PropertyDecl') continue;
      if (item.key === 'costumes') this.applyCostumes(ctx, item);
      else if (item.key === 'sounds') this.applySounds(ctx, item);
    }

    // ---- initial target properties -----------------------------------
    for (const item of items) {
      if (item.type !== 'PropertyDecl') continue;
      this.applyTargetProperty(ctx, item);
    }

    return ctx;
  }

  applyTargetProperty(ctx: Context, item: Node): void {
    const value = item.value;
    const requireNumber = (name: string): number => {
      if (!value || value.type !== 'Number') this.fail(`${name} must be a number`, item.loc);
      return value.value;
    };
    const requireBoolean = (name: string): boolean => {
      if (!value || value.type !== 'Boolean') this.fail(`${name} must be true or false`, item.loc);
      return value.value;
    };
    const requireSprite = (name: string): void => {
      if (ctx.isStage) this.fail(`${JSON.stringify(name)} is only valid in a sprite`, item.loc);
    };
    switch (item.key) {
      case 'layer': {
        const value = item.value && item.value.type === 'Number' ? item.value.value : 0;
        ctx.target.layerOrder = value;
        break;
      }
      case 'visible':
        requireSprite('visible');
        ctx.target.visible = requireBoolean('visible');
        break;
      case 'draggable':
        requireSprite('draggable');
        ctx.target.draggable = requireBoolean('draggable');
        break;
      case 'x':
        requireSprite('x');
        ctx.target.x = requireNumber('x');
        break;
      case 'y':
        requireSprite('y');
        ctx.target.y = requireNumber('y');
        break;
      case 'size':
        requireSprite('size');
        ctx.target.size = requireNumber('size');
        break;
      case 'direction':
        requireSprite('direction');
        ctx.target.direction = requireNumber('direction');
        break;
      case 'rotationStyle': {
        requireSprite('rotationStyle');
        const style = value && value.type === 'String' ? value.value : null;
        if (!ROTATION_STYLES.has(style))
          this.fail('rotationStyle must be "all around", "left-right" or "don\'t rotate"', item.loc);
        ctx.target.rotationStyle = style;
        break;
      }
      case 'costume': {
        const name = value && value.type === 'String' ? value.value : null;
        if (name === null) this.fail('costume must be a costume name string', item.loc);
        const index = ctx.target.costumes.findIndex((c) => c.name === name);
        if (index < 0) this.fail(`Unknown costume ${JSON.stringify(name)} for the initial costume`, item.loc);
        ctx.target.currentCostume = index;
        break;
      }
      case 'monitor': {
        if (!ctx.isStage) this.fail('monitor declarations are only valid in the stage', item.loc);
        const raw = value && value.type === 'String' ? value.value : null;
        if (raw === null) this.fail('monitor must be a JSON string', item.loc);
        try {
          this.monitors.push(JSON.parse(raw));
        } catch {
          this.fail('monitor must be valid JSON', item.loc);
        }
        break;
      }
      default:
        break;
    }
  }

  declareTargetVar(ctx: Context, decl: Node): void {
    if (decl.name.startsWith('$'))
      this.fail(
        `Names starting with "$" are reserved for temporary variables; rename ${JSON.stringify(decl.name)}.`,
        decl.loc,
      );
    const global = ctx.isStage;
    if (global && this.globals.has(decl.name)) {
      const first = this.globals.get(decl.name) as VarInfo;
      const where = this.where(first.loc);
      this.fail(
        `Duplicate global variable ${JSON.stringify(decl.name)}` + (where ? ` (already declared in ${where})` : ''),
        decl.loc,
      );
    }
    if (!global && ctx.vars.has(decl.name)) {
      const first = ctx.vars.get(decl.name) as VarInfo;
      const where = this.where(first.loc);
      this.fail(
        `Duplicate variable ${JSON.stringify(decl.name)} in ${ctx.targetName}` +
          (where ? ` (already declared in ${where})` : ''),
        decl.loc,
      );
    }
    let value = 0;
    if (decl.init) {
      if (
        (decl.init.type === 'ObjectLiteral' || decl.init.type === 'ArrayLiteral') &&
        !this.jsonConstant(decl.init).ok
      ) {
        this.fail(
          'JSON literals in variable initializers must be constant; assign the value inside a script instead.',
          decl.init.loc ?? decl.loc,
        );
      }
      value = this.constValue(decl.init, ctx);
    }
    const scope = global ? 'stage' : `sprite:${ctx.targetName}`;
    const id = this.newVarId(scope, 'var', decl.name);
    if (Object.hasOwn(ctx.target.variables, id) || Object.hasOwn(ctx.target.lists, id))
      this.fail(`Generated variable id collision for ${JSON.stringify(decl.name)}`, decl.loc);
    const info = {
      kind: 'var',
      id,
      name: decl.name,
      cloud: !!decl.cloud,
      value,
      loc: decl.loc,
    };
    if (global) {
      this.globals.set(decl.name, info);
    } else {
      if (decl.cloud) this.fail('`cloud let` is only valid at the top level or inside `stage`', decl.loc);
      ctx.vars.set(decl.name, info);
    }
    ctx.target.variables[info.id] = info.cloud ? [decl.name, value, true] : [decl.name, value];
  }

  declareTargetList(ctx: Context, decl: Node): void {
    if (decl.name.startsWith('$'))
      this.fail(
        `Names starting with "$" are reserved for temporary variables; rename ${JSON.stringify(decl.name)}.`,
        decl.loc,
      );
    if (ctx.isStage && this.globals.has(decl.name)) {
      const first = this.globals.get(decl.name) as VarInfo;
      const where = this.where(first.loc);
      this.fail(
        `Duplicate global variable ${JSON.stringify(decl.name)}` + (where ? ` (already declared in ${where})` : ''),
        decl.loc,
      );
    }
    if (!ctx.isStage && ctx.lists.has(decl.name)) {
      const first = ctx.lists.get(decl.name) as VarInfo;
      const where = this.where(first.loc);
      this.fail(
        `Duplicate list ${JSON.stringify(decl.name)} in ${ctx.targetName}` +
          (where ? ` (already declared in ${where})` : ''),
        decl.loc,
      );
    }
    const items = decl.items.map((expr: Node) => String(this.constValue(expr, ctx)));
    const scope = ctx.isStage ? 'stage' : `sprite:${ctx.targetName}`;
    const id = this.newVarId(scope, 'list', decl.name);
    if (Object.hasOwn(ctx.target.variables, id) || Object.hasOwn(ctx.target.lists, id))
      this.fail(`Generated list id collision for ${JSON.stringify(decl.name)}`, decl.loc);
    const info = {
      kind: 'list',
      id,
      name: decl.name,
      value: items,
      loc: decl.loc,
    };
    if (ctx.isStage) this.globals.set(decl.name, info);
    else ctx.lists.set(decl.name, info);
    ctx.target.lists[info.id] = [decl.name, items];
  }

  declareFunction(ctx: Context, decl: Node): void {
    if (ctx.funcs.has(decl.name)) {
      const first = ctx.funcs.get(decl.name) as FunctionInfo;
      const where = this.where(first.loc);
      this.fail(
        `Duplicate function ${JSON.stringify(decl.name)} in ${ctx.targetName}` +
          (where ? ` (already declared in ${where})` : ''),
        decl.loc,
      );
    }
    for (const param of decl.params as Node[]) {
      if (param.name.startsWith('$'))
        this.fail(
          `Names starting with "$" are reserved for temporary variables; rename parameter ${JSON.stringify(param.name)}.`,
          decl.loc,
        );
    }
    const argIds = (decl.params as Node[]).map((_: any, i: number) => `arg${i}`);
    const proccode = decl.params.length
      ? `${decl.name} ${(decl.params as Node[]).map((param: Node) => (param.boolean ? '%b' : '%s')).join(' ')}`
      : decl.name;
    ctx.funcs.set(decl.name, {
      name: decl.name,
      params: decl.params,
      argIds,
      proccode,
      returns: decl.returns,
      warp: !!decl.warp,
      decl,
      loc: decl.loc,
      definitionId: null,
    });
  }

  constValue(expr: Node | null | undefined, ctx?: Context | null): any {
    if (!expr) return 0;
    switch (expr.type) {
      case 'Number':
        return expr.value;
      case 'String':
        return expr.value;
      case 'Boolean':
        return expr.value;
      case 'ObjectLiteral':
      case 'ArrayLiteral':
      case 'Null': {
        const constant = this.jsonConstant(expr);
        return constant.ok ? JSON.stringify(constant.value) : 0;
      }
      case 'Identifier': {
        const resolved = ctx ? ctx.resolveValue(expr.name) : this.globals.get(expr.name);
        if (resolved && resolved.kind === 'var') {
          const raw = resolved.value ?? this.globals.get(expr.name)?.value;
          return raw === undefined ? 0 : raw;
        }
        return 0;
      }
      case 'Unary':
        if (expr.op === '-') return -Number(this.constValue(expr.operand, ctx));
        return 0;
      default:
        return 0;
    }
  }

  // ----------------------------------------------------------- assets

  applyCostumes(ctx: Context, property: Node): void {
    for (const entry of property.value) {
      const format = detectFormat(entry.value);
      if (!COSTUME_FORMATS.has(format))
        this.warnings.push(
          `costume ${JSON.stringify(entry.key)} uses dataFormat ` +
            `"${format}"; Scratch 3 costumes are svg, png or jpg`,
        );
      const buffer = this.readAsset(entry.value, entry.loc);
      const { width, height } = imageSize(buffer, format);
      const asset = this.registerAsset(buffer, format);
      ctx.target.costumes.push({
        name: entry.key,
        // Scratch 3 saves bitmap costumes at 2x; the VM converts a 1 to 2 on
        // load anyway (`import/load-costume.js`), and the renderer's
        // BitmapSkin defaults to 2. SVGs are always 1.
        bitmapResolution: format === 'svg' ? 1 : 2,
        dataFormat: format,
        assetId: asset.assetId,
        md5ext: asset.md5ext,
        rotationCenterX: width / 2,
        rotationCenterY: height / 2,
      });
    }
  }

  applySounds(ctx: Context, property: Node): void {
    for (const entry of property.value) {
      const format = detectFormat(entry.value);
      if (!SOUND_FORMATS.has(format))
        this.warnings.push(
          `sound ${JSON.stringify(entry.key)} uses dataFormat ` + `"${format}"; Scratch 3 sounds are wav or mp3`,
        );
      const buffer = this.readAsset(entry.value, entry.loc);
      const info = format === 'wav' ? wavInfo(buffer) : { rate: 48000, sampleCount: 0 };
      const asset = this.registerAsset(buffer, format);
      ctx.target.sounds.push({
        name: entry.key,
        assetId: asset.assetId,
        dataFormat: format,
        format: '',
        rate: info.rate,
        sampleCount: info.sampleCount,
        md5ext: asset.md5ext,
      });
    }
  }

  readAsset(filePath: string, loc?: any): Uint8Array {
    if (!this.loadAsset) this.fail(`Cannot load asset ${JSON.stringify(filePath)}: no asset loader configured`, loc);
    try {
      const buffer = this.loadAsset(filePath, loc);
      const file = loc && loc.file ? projectRelativePath(String(loc.file)) : null;
      const key = `${file ?? ''}\0${filePath}`;
      if (!this.assetDependencyMap.has(key)) {
        this.assetDependencyMap.set(key, { file, path: String(filePath), hash: sha256(buffer) });
      }
      return buffer;
    } catch (err) {
      this.fail(`Unable to read asset ${JSON.stringify(filePath)}: ${(err as Error).message}`, loc);
    }
  }

  // ------------------------------------------------------------- pass 2

  emitTargetScripts(ctx: Context): void {
    const previous = this.ctx;
    this.ctx = ctx;
    const body = ctx.bodyItems;
    for (const item of body) {
      if (item.type === 'HatDecl') {
        this.emitHat(ctx, item);
      } else if (item.type === 'FunctionDecl') {
        this.emitFunction(ctx, item);
      } else if (item.type === 'PropertyDecl' || item.type === 'VarDecl' || item.type === 'ListDecl') {
        // handled in pass 1
      } else {
        this.fail('Statements must appear inside a `when ... { }` hat block', item.loc);
      }
    }
    this.ctx = previous;
  }

  emitHat(ctx: Context, decl: Node): any {
    const short = decl.event.segments[decl.event.segments.length - 1];
    // Prefer the fully qualified name so extensions can expose hats such as
    // `signals.onMessage`; otherwise fall back to the built-in aliases.
    const fullyQualified = this.catalog[decl.event.name];
    const canonical = HAT_ALIASES[short] || `events.${short}`;
    const entry = fullyQualified && fullyQualified.kind === 'hat' ? fullyQualified : this.catalog[canonical];
    if (!entry || entry.kind !== 'hat') this.fail(`Unknown event ${JSON.stringify(short)}`, decl.loc);

    const fields: Record<string, any> = {};
    const inputs: Record<string, any> = {};
    const argSpecs: any[] = entry.args || [];
    if (decl.event.args.length > argSpecs.length) {
      this.fail(`Event ${short} accepts at most ${argSpecs.length} argument(s)`, decl.loc);
    }
    argSpecs.forEach((spec, i) => {
      const argExpr = decl.event.args[i];
      if (spec.field && !spec.input) {
        if (spec.type === 'broadcast') {
          const name = argExpr ? String(this.literalValue(argExpr)) : spec.default;
          fields[spec.field] = [name, this.broadcast(name)];
        } else {
          const value = argExpr ? this.literalValue(argExpr) : spec.default;
          fields[spec.field] = [String(value ?? spec.value ?? '')];
        }
      } else if (spec.input) {
        inputs[spec.input] = this.buildInputForSpec(spec, argExpr, null);
      }
    });

    const id = this.addBlock(ctx, {
      opcode: entry.opcode,
      fields,
      inputs,
      topLevel: true,
      loc: decl.loc,
    });
    this.attachNodeComments(ctx, decl, id);
    // re-parent any inputs that referenced this hat
    this.reparentInputs(ctx, id, inputs);
    const first = this.emitBodyWithDefers(ctx, decl.body, id);
    if (first) ctx.target.blocks[id].next = first;
    return id;
  }

  emitFunction(ctx: Context, decl: Node): any {
    const fn = ctx.funcs.get(decl.name) as FunctionInfo;
    const defId = this.addBlock(ctx, {
      opcode: fn.returns ? 'procedures_definition_return' : 'procedures_definition',
      topLevel: true,
      loc: decl.loc,
    });
    this.attachNodeComments(ctx, decl, defId);

    const protoId = this.uid('proto');
    if (Object.hasOwn(ctx.target.blocks, protoId)) this.fail(`Generated prototype id collision: ${protoId}`, decl.loc);
    const protoInputs: Record<string, any> = {};
    for (let i = 0; i < fn.params.length; i++) {
      const param = fn.params[i];
      const repId = this.addBlock(ctx, {
        opcode: param.boolean ? 'argument_reporter_boolean' : 'argument_reporter_string_number',
        shadow: true,
        parent: protoId,
        fields: { VALUE: [param.name, null] },
        loc: decl.loc,
      });
      protoInputs[fn.argIds[i]] = [1, repId];
    }
    ctx.target.blocks[protoId] = {
      opcode: 'procedures_prototype',
      next: null,
      parent: defId,
      inputs: protoInputs,
      fields: {},
      shadow: true,
      topLevel: false,
      mutation: {
        tagName: 'mutation',
        children: [],
        proccode: fn.proccode,
        argumentids: JSON.stringify(fn.argIds),
        argumentnames: JSON.stringify(fn.params.map((p) => p.name)),
        argumentdefaults: JSON.stringify(fn.params.map(() => '')),
        warp: String(fn.warp),
        ...(fn.returns ? { returns: 'true' } : {}),
      },
    };
    ctx.target.blocks[defId].inputs.custom_block = [1, protoId];
    fn.definitionId = defId;

    // Compile body with parameters in scope.
    const scope = new Map();
    for (const param of fn.params) scope.set(param.name, param);
    ctx.paramScopes.push(scope);
    try {
      const first = this.emitBodyWithDefers(ctx, decl.body, defId);
      if (first) ctx.target.blocks[defId].next = first;
    } finally {
      ctx.paramScopes.pop();
    }
  }

  // ------------------------------------------------------------- comments

  /**
   * Emit the comments attached to one AST node as a single Scratch block
   * comment. Scratch links a comment from both ends (`block.comment` and
   * `comment.blockId`), so both are written here.
   * @param {Context} ctx
   * @param {{comments?: string[]}} node
   * @param {string} blockId
   */
  attachNodeComments(ctx: Context, node: Node, blockId: string): void {
    if (!node.comments || node.comments.length === 0) return;
    const block = ctx.target.blocks[blockId];
    if (!block) return;
    const id = this.uid('c');
    if (Object.hasOwn(ctx.target.comments, id)) this.fail(`Generated comment id collision: ${id}`, node.loc);
    block.comment = id;
    ctx.target.comments[id] = {
      blockId,
      // The editor positions attached comments next to their block when both
      // coordinates are missing (`ScratchBlockComment.autoPosition_`).
      x: null,
      y: null,
      width: COMMENT_WIDTH,
      height: COMMENT_HEIGHT,
      minimized: false,
      text: node.comments.join('\n'),
    };
  }

  /**
   * Add a comment that floats on the target's workspace instead of a block.
   * @param {Context} ctx
   * @param {string} text
   * @param {{width?: number, height?: number}} [size]
   */
  addWorkspaceComment(ctx: Context, text: string, { width = COMMENT_WIDTH, height = COMMENT_HEIGHT } = {}) {
    const id = this.uid('c');
    if (Object.hasOwn(ctx.target.comments, id)) this.fail(`Generated comment id collision: ${id}`);
    ctx.target.comments[id] = {
      blockId: null,
      x: null,
      y: null,
      width,
      height,
      minimized: false,
      text,
    };
  }

  /** Place standalone comments in the targets they were declared in. */
  emitStandaloneComments(ast: Node, contexts: Context[]): void {
    const standalone = ast.standaloneComments || [];
    if (standalone.length === 0) return;
    // Sprite comments are routed by name; stage comments carry an explicit
    // flag so a sprite named "Stage" cannot steal them.
    const byName = new Map();
    for (const ctx of contexts) {
      if (!ctx.target.isStage) byName.set(ctx.target.name, ctx);
    }
    for (const comment of standalone) {
      const ctx = comment.stage ? this.stageCtx : byName.get(comment.target) || this.stageCtx;
      this.addWorkspaceComment(ctx, comment.text);
    }
  }

  // --------------------------------------------------------- block utils

  reparentInputs(ctx: Context, parentId: string, inputs: any): void {
    for (const value of Object.values(inputs)) {
      if (!Array.isArray(value)) continue;
      for (let i = 1; i < value.length; i++) {
        const ref = value[i];
        if (typeof ref === 'string' && ctx.target.blocks[ref]) {
          ctx.target.blocks[ref].parent = parentId;
        }
      }
    }
  }

  addBlock(ctx: Context, opts: any): string {
    const id = this.uid();
    if (Object.hasOwn(ctx.target.blocks, id))
      this.fail(`Generated block id collision: ${id}`, opts.loc ?? this.currentLoc);
    const block: ProjectBlock = {
      opcode: opts.opcode,
      next: opts.next || null,
      parent: opts.parent || null,
      inputs: opts.inputs || {},
      fields: opts.fields || {},
      shadow: !!opts.shadow,
      topLevel: !!opts.topLevel,
    };
    if (opts.topLevel) {
      block.x = opts.x || 0;
      block.y = opts.y || 0;
    }
    if (opts.mutation) block.mutation = opts.mutation;
    ctx.target.blocks[id] = block;
    recordBlockLocation(this.sourceMap, id, ctx.target.name, opts.loc ?? this.currentLoc);
    return id;
  }

  newStack(ctx: Context, statements: Node[], parentId: string | null): string | null {
    let first = null;
    let prev = null;
    for (const statement of statements) {
      const prevTail = prev != null ? this.lastStackBlock(ctx, prev) : null;
      if (prevTail != null && this.blockEndsScript(ctx, prevTail)) {
        this.fail(
          `No statements can follow ${this.terminalDescription(ctx, prevTail)}; ` +
            'nothing can connect below a block that ends the script',
          statement.loc,
        );
      }
      const id = this.compileStatement(ctx, statement);
      if (id == null) {
        // A statement stripped in build mode (run-only block) still carries
        // its notes: keep them on the workspace instead of dropping them.
        if (statement.comments && statement.comments.length)
          this.addWorkspaceComment(ctx, statement.comments.join('\n'));
        continue;
      }
      this.attachNodeComments(ctx, statement, id);
      if (first == null) {
        first = id;
        ctx.target.blocks[id].parent = parentId;
      } else {
        const tail = this.lastStackBlock(ctx, prev as string);
        ctx.target.blocks[tail].next = id;
        ctx.target.blocks[id].parent = tail;
      }
      prev = id;
    }
    return first;
  }

  /** Last block in a top-level next chain. */
  lastStackBlock(ctx: Context, first: string): string {
    let last = first;
    const seen = new Set<string>();
    while (ctx.target.blocks[last]?.next && !seen.has(last)) {
      seen.add(last);
      last = ctx.target.blocks[last].next as string;
    }
    return last;
  }

  /** Private target variable used for lowering control-flow values. */
  createTempVar(ctx: Context, label: string): { name: string; id: string } {
    let name: string;
    const taken = (candidate: string) =>
      ctx.vars.has(candidate) ||
      ctx.lists.has(candidate) ||
      this.globals.has(candidate) ||
      Object.values(ctx.target.variables).some((entry: any) => Array.isArray(entry) && entry[0] === candidate);
    do {
      this.tempCounter += 1;
      name = `__fx_${label}_${this.tempCounter}`;
    } while (taken(name));
    const id = this.newVarId(this.targetScope || 'stage', 'var', name);
    if (Object.hasOwn(ctx.target.variables, id) || Object.hasOwn(ctx.target.lists, id))
      this.fail(`Generated temporary variable id collision for ${name}`);
    ctx.target.variables[id] = [name, 0];
    return { name, id };
  }

  /** Statements for a set of defers, newest first. */
  cleanupStatements(cleanups: Node[][]): Node[] {
    const out: Node[] = [];
    for (let index = cleanups.length - 1; index >= 0; index -= 1) out.push(...(cleanups[index] ?? []));
    return out;
  }

  /** Reject cleanup constructs that would stop or redirect the script. */
  validateDeferCleanup(ctx: Context, statements: Node[], rootLoc: any): void {
    const visit = (statement: any) => {
      if (!statement) return;
      if (statement.type === 'Return') this.fail('defer cleanup cannot contain `return`', statement.loc ?? rootLoc);
      if (statement.type === 'Defer')
        this.fail('defer cleanup cannot contain another `defer`', statement.loc ?? rootLoc);
      if (statement.type === 'BlockCall' && ['control.stop', 'control.deleteThisClone'].includes(statement.name))
        this.fail(`defer cleanup cannot call ${statement.name}()`, statement.loc ?? rootLoc);
      if (statement.type === 'If') {
        for (const item of statement.then ?? []) visit(item);
        for (const item of statement.else ?? []) visit(item);
      } else if (['Repeat', 'While', 'Forever', 'BlockCall', 'Match'].includes(statement.type)) {
        if (statement.type === 'BlockCall') {
          for (const item of statement.body ?? []) visit(item);
          for (const item of statement.else ?? []) visit(item);
        } else if (statement.type === 'Match') {
          for (const kase of statement.cases ?? []) for (const item of kase.body ?? []) visit(item);
          for (const item of statement.else ?? []) visit(item);
        } else {
          for (const item of statement.body ?? []) visit(item);
        }
      }
    };
    for (const statement of statements ?? []) visit(statement);
    void ctx;
  }

  /** Separate direct defers from normal statements in a script or function. */
  extractDefers(ctx: Context, statements: Node[]): { statements: Node[]; cleanups: Node[][] } {
    const normal: Node[] = [];
    const cleanups: Node[][] = [];
    for (const statement of statements ?? []) {
      if (statement.type === 'Defer') {
        this.validateDeferCleanup(ctx, statement.body ?? [], statement.loc);
        cleanups.push(statement.body ?? []);
      } else {
        normal.push(statement);
      }
    }
    return { statements: normal, cleanups };
  }

  appendCleanups(ctx: Context, first: string | null, parentId: string | null, cleanups: Node[][]): string | null {
    const cleanup = this.cleanupStatements(cleanups);
    if (cleanup.length === 0) return first;
    const last = first ? this.lastStackBlock(ctx, first) : null;
    if (last && this.blockEndsScript(ctx, last)) return first;
    this.deferScopes.push([]);
    try {
      const tailFirst = this.newStack(ctx, cleanup, last ?? parentId);
      if (!tailFirst) return first;
      if (last) {
        ctx.target.blocks[last].next = tailFirst;
        ctx.target.blocks[tailFirst].parent = last;
        return first;
      }
      return tailFirst;
    } finally {
      this.deferScopes.pop();
    }
  }

  /** Compile a script/function body with its direct defer cleanup. */
  emitBodyWithDefers(ctx: Context, body: Node[], parentId: string | null): string | null {
    const { statements, cleanups } = this.extractDefers(ctx, body);
    this.deferScopes.push(cleanups);
    try {
      const first = this.newStack(ctx, statements, parentId);
      return this.appendCleanups(ctx, first, parentId, cleanups);
    } finally {
      this.deferScopes.pop();
    }
  }

  matchLabelNode(node: Node, loc: any): Node {
    if (node.type === 'Number' || node.type === 'String' || node.type === 'Boolean') return node;
    if (node.type === 'Unary' && node.op === '-' && node.operand?.type === 'Number')
      return { type: 'Number', value: -Number(node.operand.value), loc: node.loc ?? loc };
    this.fail('match case labels must be constant numbers, strings, or booleans', node.loc ?? loc);
  }

  buildMatchCases(ctx: Context, node: Node, temp: { name: string; id: string }, index: number): string {
    const kase = node.cases[index];
    const last = index === node.cases.length - 1;
    const hasElse = node.else != null;
    const alternate = !last || hasElse;
    const id = this.addBlock(ctx, {
      opcode: alternate ? 'control_if_else' : 'control_if',
      loc: kase.loc,
    });
    const tempExpr = {
      type: 'Identifier',
      name: temp.name,
      segments: [temp.name],
      loc: kase.loc,
    };
    let cond: Node | null = null;
    for (const label of kase.labels ?? []) {
      const literal = this.matchLabelNode(label, kase.loc);
      const eq: Node = { type: 'Binary', op: '==', left: tempExpr, right: literal, loc: label.loc ?? kase.loc };
      cond = cond ? { type: 'Binary', op: 'or', left: cond, right: eq, loc: label.loc ?? kase.loc } : eq;
    }
    ctx.target.blocks[id].inputs.CONDITION = this.booleanInput(ctx, cond, id);
    const thenFirst = this.newStack(ctx, kase.body ?? [], id);
    if (thenFirst) ctx.target.blocks[id].inputs.SUBSTACK = [2, thenFirst];
    if (!last) {
      const next = this.buildMatchCases(ctx, node, temp, index + 1);
      ctx.target.blocks[id].inputs.SUBSTACK2 = [2, next];
      ctx.target.blocks[next].parent = id;
    } else if (hasElse) {
      const elseFirst = this.newStack(ctx, node.else ?? [], id);
      if (elseFirst) ctx.target.blocks[id].inputs.SUBSTACK2 = [2, elseFirst];
    }
    return id;
  }

  compileMatch(ctx: Context, node: Node): string {
    const temp = this.createTempVar(ctx, 'match');
    const setBlock = this.addBlock(ctx, { opcode: 'data_setvariableto', loc: node.loc });
    ctx.target.blocks[setBlock].fields = { VARIABLE: [temp.name, temp.id] };
    ctx.target.blocks[setBlock].inputs.VALUE = this.buildInputForSpec({ type: 'any' }, node.value, setBlock);
    this.reparentInputs(ctx, setBlock, ctx.target.blocks[setBlock].inputs);
    ctx.vars.set(temp.name, { kind: 'var', id: temp.id, name: temp.name, value: 0 });
    let chain: string;
    try {
      chain = this.buildMatchCases(ctx, node, temp, 0);
    } finally {
      ctx.vars.delete(temp.name);
    }
    ctx.target.blocks[setBlock].next = chain;
    ctx.target.blocks[chain].parent = setBlock;
    return setBlock;
  }

  /** Lazily add the private helper used by `??`. */
  defaultHelperName(ctx: Context, loc: any): string {
    if (ctx.defaultHelper) return ctx.defaultHelper;
    let name = '__fx_default';
    let suffix = 1;
    while (ctx.funcs.has(name)) {
      suffix += 1;
      name = `__fx_default_${suffix}`;
    }
    const idNode = (value: string): Node => ({
      type: 'Identifier',
      name: value,
      segments: [value],
      loc,
    });
    const decl: Node = {
      type: 'FunctionDecl',
      name,
      params: [
        { name: 'value', boolean: false, type: null, loc },
        { name: 'fallback', boolean: false, type: null, loc },
      ],
      returns: true,
      warp: true,
      body: [
        {
          type: 'If',
          cond: {
            type: 'Binary',
            op: '>',
            left: {
              type: 'Call',
              name: 'operators.length',
              segments: ['operators', 'length'],
              args: [idNode('value')],
              loc,
            },
            right: { type: 'Number', value: 0, loc },
            loc,
          },
          then: [{ type: 'Return', value: idNode('value'), loc }],
          else: null,
          loc,
        },
        { type: 'Return', value: idNode('fallback'), loc },
      ],
      loc,
    };
    const savedDefers = this.deferScopes;
    this.deferScopes = [];
    try {
      this.declareFunction(ctx, decl);
      this.emitFunction(ctx, decl);
    } finally {
      this.deferScopes = savedDefers;
    }
    ctx.defaultHelper = name;
    return name;
  }

  /**
   * Whether a compiled block has no next-statement connection in the editor.
   * `control.forever` is excluded: PenguinMod grows a next connection for it
   * via its `hasbreak` mutation (see `dynamicNext`).
   * @param {Context} ctx
   * @param {string} id
   */
  blockEndsScript(ctx: Context, id: string): boolean {
    const block = ctx.target.blocks[id];
    if (!block) return false;
    if (TERMINAL_OPCODES.has(block.opcode)) return true;
    if (block.opcode === 'control_stop') {
      return !(block.mutation && block.mutation.hasnext);
    }
    return false;
  }

  /** Human-readable name for a block that ends the script. */
  terminalDescription(ctx: Context, id: string): string {
    const block = ctx.target.blocks[id];
    if (block.opcode === 'procedures_return') return '`return`';
    if (block.opcode === 'control_delete_this_clone') return '`control.deleteThisClone()`';
    if (block.opcode === 'control_exitLoop') return '`control.escapeLoop()`';
    if (block.opcode === 'control_continueLoop') return '`control.continueLoop()`';
    if (block.opcode === 'control_stop') {
      const option = block.fields.STOP_OPTION ? block.fields.STOP_OPTION[0] : 'all';
      return `\`control.stop(${JSON.stringify(option)})\``;
    }
    return `\`${block.opcode}\``;
  }

  // ------------------------------------------------------- statements

  compileStatement(ctx: Context, node: any): any {
    const previous = this.currentLoc;
    this.currentLoc = node.loc ?? previous;
    try {
      switch (node.type) {
        case 'BlockCall':
          return this.compileBlockCallStatement(ctx, node);
        case 'Assign':
          return this.compileAssign(ctx, node);
        case 'If':
          return this.compileIf(ctx, node);
        case 'Match':
          return this.compileMatch(ctx, node);
        case 'Defer':
          this.fail('defer must be directly inside a script or function body', node.loc);
          break;
        case 'FakeDecl':
          this.fail('fake is only valid in test files', node.loc);
          break;
        case 'Repeat':
          return this.compileRepeat(ctx, node);
        case 'While':
          return this.compileWhile(ctx, node);
        case 'Forever':
          return this.compileForever(ctx, node);
        case 'Return':
          return this.compileReturn(ctx, node);
        case 'TempVarDecl':
          return this.compileTempVarDecl(ctx, node);
        case 'Delete':
          return this.compileDelete(ctx, node);
        default:
          this.fail(`Unsupported statement ${node.type}`, node.loc);
      }
      return null;
    } finally {
      this.currentLoc = previous;
    }
  }

  compileBlockCallStatement(ctx: Context, node: any): any {
    const result = this.emitCall(ctx, node, null);
    if (result.ignored) return null;
    if (result.kind === 'reporter' || result.kind === 'boolean') {
      const entry = result.entry ?? this.catalog[node.name];
      if (entry?.allowStatement && this.runMode && result.id) {
        // Endpoint blocks return result JSON so a script can inspect errors.
        // When a script ignores the value, wrap the reporter in a no-op
        // command so it still runs as a stack statement.
        const id = this.addBlock(ctx, { opcode: 'fxRun_discard' });
        ctx.target.blocks[id].inputs = { VALUE: [3, result.id, [10, '']] };
        ctx.target.blocks[result.id].parent = id;
        return id;
      }
      this.fail(`${node.name} returns a value and cannot be used as a statement`, node.loc);
    }
    if (node.body) {
      const entry = result.entry;
      const subNames = entry
        ? Object.keys(entry.inputs || {}).filter((key) => entry.inputs?.[key]?.type === 'substack')
        : [];
      if (!subNames.length) this.fail(`${node.name} cannot take a block body`, node.loc);
      const first = this.newStack(ctx, node.body, result.id);
      if (first) ctx.target.blocks[result.id].inputs![subNames[0] as string] = [2, first];
      if (node.else) {
        if (subNames[1]) {
          const firstElse = this.newStack(ctx, node.else, result.id);
          if (firstElse) ctx.target.blocks[result.id].inputs![subNames[1] as string] = [2, firstElse];
        } else {
          this.fail(`${node.name} does not support an else branch`, node.loc);
        }
      }
    }
    return result.id;
  }

  compileAssign(ctx: Context, node: any): any {
    if (node.target && node.target.type !== 'Identifier') return this.compileJsonAssign(ctx, node);
    const sigil = /^(\$\$?)([A-Za-z_][A-Za-z0-9_]*)$/.exec(node.name);
    if (sigil) return this.compileSigilAssign(ctx, node, sigil);
    if (node.name.startsWith('$'))
      this.fail(`Invalid temporary variable reference ${JSON.stringify(node.name)}`, node.loc);
    const resolved = ctx.resolveValue(node.name);
    if (resolved && resolved.kind === 'param') {
      if (node.op !== '=') this.fail(`Parameters only support plain assignment with "="`, node.loc);
      return this.emitProcedureSetBlock(ctx, resolved.param.name, node.value, null, !!resolved.param.boolean);
    }
    if (!resolved || resolved.kind !== 'var') {
      this.fail(`Unknown variable ${JSON.stringify(node.name)}`, node.loc);
    }
    const variableField = [resolved.name, resolved.id];
    if (node.op === '=') {
      const id = this.addBlock(ctx, {
        opcode: 'data_setvariableto',
        fields: { VARIABLE: variableField },
      });
      ctx.target.blocks[id].inputs.VALUE = this.buildInputForSpec({ type: 'any' }, node.value, id);
      return id;
    }
    if (node.op === '+=') {
      const id = this.addBlock(ctx, {
        opcode: 'data_changevariableby',
        fields: { VARIABLE: variableField },
      });
      ctx.target.blocks[id].inputs.VALUE = this.buildInputForSpec({ type: 'any' }, node.value, id);
      return id;
    }
    // -=, *=, /= become `set x = <op>(x, value)`
    const opMap: Record<string, string> = {
      '-=': 'operators.subtract',
      '*=': 'operators.multiply',
      '/=': 'operators.divide',
    };
    const id = this.addBlock(ctx, {
      opcode: 'data_setvariableto',
      fields: { VARIABLE: variableField },
    });
    const opName = opMap[node.op] as string;
    const operatorId = this.emitBinaryBlock(
      ctx,
      opName,
      id,
      {
        type: 'Identifier',
        name: node.name,
        segments: [node.name],
        loc: node.loc,
      },
      node.value,
    );
    ctx.target.blocks[id].inputs.VALUE = [3, operatorId, [10, '']];
    return id;
  }

  compileTempVarDecl(ctx: Context, node: any): any {
    if (node.name.startsWith('$'))
      this.fail('Temporary variable names cannot start with "$"; use a plain name.', node.loc);
    const name = node.kind === 'runtime' ? 'tempvars.setRuntime' : 'tempvars.setThread';
    const entry = this.catalog[name];
    if (!entry) this.fail('Temporary variables are not available in this Fx build', node.loc);
    return this.emitCatalogCall(
      ctx,
      {
        name,
        segments: name.split('.'),
        args: [
          { type: 'String', value: node.name, loc: node.loc },
          node.init ?? { type: 'String', value: '0', loc: node.loc },
        ],
        loc: node.loc,
      },
      entry,
      null,
    ).id;
  }

  compileSigilAssign(ctx: Context, node: any, sigil: RegExpExecArray): any {
    if (node.op !== '=' && node.op !== '+=')
      this.fail(
        `Temporary variables only support "=" and "+="; ${JSON.stringify(node.op)} is not available.`,
        node.loc,
      );
    const kind = sigil[1] === '$$' ? 'Runtime' : 'Thread';
    const action = node.op === '=' ? 'set' : 'change';
    const name = `tempvars.${action}${kind}`;
    const entry = this.catalog[name];
    if (!entry) this.fail('Temporary variables are not available in this Fx build', node.loc);
    return this.emitCatalogCall(
      ctx,
      {
        name,
        segments: name.split('.'),
        args: [{ type: 'String', value: sigil[2], loc: node.loc }, node.value],
        loc: node.loc,
      },
      entry,
      null,
    ).id;
  }

  compileIf(ctx: Context, node: any): any {
    const id = this.addBlock(ctx, {
      opcode: node.else ? 'control_if_else' : 'control_if',
    });
    ctx.target.blocks[id].inputs.CONDITION = this.booleanInput(ctx, node.cond, id);
    const first = this.newStack(ctx, node.then, id);
    if (first) ctx.target.blocks[id].inputs.SUBSTACK = [2, first];
    if (node.else) {
      const firstElse = this.newStack(ctx, node.else, id);
      if (firstElse) ctx.target.blocks[id].inputs.SUBSTACK2 = [2, firstElse];
    }
    return id;
  }

  compileRepeat(ctx: Context, node: any): any {
    const id = this.addBlock(ctx, { opcode: 'control_repeat' });
    ctx.target.blocks[id].inputs.TIMES = this.buildInputForSpec({ type: 'whole' }, node.count, id);
    const first = this.newStack(ctx, node.body, id);
    if (first) ctx.target.blocks[id].inputs.SUBSTACK = [2, first];
    return id;
  }

  compileWhile(ctx: Context, node: any): any {
    const id = this.addBlock(ctx, { opcode: 'control_repeat_until' });
    // while (cond) == repeat until (not cond)
    const notId = this.addBlock(ctx, { opcode: 'operator_not', parent: id });
    ctx.target.blocks[notId].inputs.OPERAND = this.booleanInput(ctx, node.cond, notId);
    ctx.target.blocks[id].inputs.CONDITION = [2, notId];
    const first = this.newStack(ctx, node.body, id);
    if (first) ctx.target.blocks[id].inputs.SUBSTACK = [2, first];
    return id;
  }

  compileForever(ctx: Context, node: any): any {
    const id = this.addBlock(ctx, { opcode: 'control_forever' });
    const first = this.newStack(ctx, node.body, id);
    if (first) ctx.target.blocks[id].inputs.SUBSTACK = [2, first];
    return id;
  }

  compileReturn(ctx: Context, node: any): any {
    const scope = this.deferScopes[this.deferScopes.length - 1];
    const cleanups = scope && scope.length ? scope : [];
    if (cleanups.length === 0) {
      const id = this.addBlock(ctx, { opcode: 'procedures_return' });
      ctx.target.blocks[id].inputs.return = node.value
        ? this.buildInputForSpec({ type: 'any' }, node.value, id)
        : [1, [10, '']];
      return id;
    }

    let first: string | null = null;
    let last: string | null = null;
    let returnInput: any = [1, [10, '']];
    if (node.value) {
      const temp = this.createTempVar(ctx, 'return');
      const setBlock = this.addBlock(ctx, { opcode: 'data_setvariableto', loc: node.loc });
      ctx.target.blocks[setBlock].fields = { VARIABLE: [temp.name, temp.id] };
      ctx.target.blocks[setBlock].inputs.VALUE = this.buildInputForSpec({ type: 'any' }, node.value, setBlock);
      this.reparentInputs(ctx, setBlock, ctx.target.blocks[setBlock].inputs);
      first = setBlock;
      last = setBlock;
      returnInput = [3, [12, temp.name, temp.id], [10, '']];
    }

    const cleanup = this.cleanupStatements(cleanups);
    if (cleanup.length) {
      this.deferScopes.push([]);
      try {
        const cleanupFirst = this.newStack(ctx, cleanup, last);
        if (cleanupFirst) {
          if (last) {
            ctx.target.blocks[last].next = cleanupFirst;
            ctx.target.blocks[cleanupFirst].parent = last;
          } else {
            first = cleanupFirst;
          }
          last = this.lastStackBlock(ctx, cleanupFirst);
        }
      } finally {
        this.deferScopes.pop();
      }
    }

    const retId = this.addBlock(ctx, { opcode: 'procedures_return', loc: node.loc });
    ctx.target.blocks[retId].inputs.return = returnInput;
    if (last) {
      ctx.target.blocks[last].next = retId;
      ctx.target.blocks[retId].parent = last;
    } else {
      first = retId;
    }
    return first as string;
  }

  // -------------------------------------------------------- call dispatch

  /**
   * Emit a call node. Returns {id, kind, entry?}.
   */
  emitCall(ctx: Context, node: any, parentId: string | null): any {
    const previous = this.currentLoc;
    this.currentLoc = node.loc ?? previous;
    try {
      const segments = node.segments;
      const entry = this.catalog[node.name];

      // List method: `items.push(x)`, `items.at(i)`, ...
      if (segments.length === 2) {
        const listInfo = ctx.resolveList(segments[0]);
        // Canonical list methods take precedence; aliases resolve in emitListCall
        // only when the name does not identify a catalog block.
        if (listInfo && (Object.hasOwn(LIST_OPS, segments[1]) || !entry))
          return this.emitListCall(ctx, node, listInfo, parentId);
      }

      if (entry) return this.emitCatalogCall(ctx, node, entry, parentId);

      if (segments.length === 1 && ctx.funcs.has(node.name)) {
        return this.emitProcedureCall(ctx, node, ctx.funcs.get(node.name) as FunctionInfo, parentId);
      }

      this.fail(`Unknown block or function ${JSON.stringify(node.name)}`, node.loc);
      return null;
    } finally {
      this.currentLoc = previous;
    }
  }

  emitCatalogCall(ctx: Context, node: any, entry: CatalogEntry, parentId: string | null): any {
    if (entry.kind === 'hat') this.fail(`${node.name} is an event and cannot be called`, node.loc);
    if (entry.opcode === 'procedures_set') {
      if (node.args.length !== 2) this.fail(`${node.name} expects a parameter name and a value`, node.loc);
      const name = String(this.literalValue(node.args[0]));
      const id = this.emitProcedureSetBlock(ctx, name, node.args[1], parentId);
      return { id, kind: 'command', entry };
    }
    if (entry.runOnly && !this.runMode) {
      // A build strips run-only blocks. Commands disappear entirely; a
      // reporter such as `run.prompt` folds to an empty string so surrounding
      // expressions and assignments still compile normally.
      return {
        id: null,
        kind: entry.kind || 'command',
        entry,
        ignored: true,
        prim: [10, entry.kind === 'boolean' ? 'false' : ''],
      };
    }
    if (entry.requiresExtension) {
      const id = entry.extension || extensionForOpcode(entry.opcode ?? '');
      if (id && !this.requiredExtensions.has(id)) this.requiredExtensions.set(id, node.loc);
    }
    const fieldNames = Object.keys(entry.fields || {});
    const inputNames = Object.keys(entry.inputs || {});

    // Extendable blocks take any number of arguments. A call with more than
    // the block's own inputs folds into a left-associated chain of the same
    // two-input vanilla block, so `operators.join(a, b, c)` becomes
    // `join(join(a, b), c)` and still loads in plain Scratch.
    if (entry.extendable && node.args.length > inputNames.length + fieldNames.length) {
      return this.emitExtendableCall(ctx, node, entry, parentId);
    }

    const id = this.addBlock(ctx, { opcode: entry.opcode, parent: parentId });

    if (node.args.length > inputNames.length + fieldNames.length) {
      this.fail(`${node.name} expects at most ${inputNames.length + fieldNames.length} argument(s)`, node.loc);
    }

    const fields: Record<string, any> = {};
    for (const [name, value] of Object.entries(entry.fields || {})) {
      fields[name] = Array.isArray(value) ? value : [String(value)];
    }

    // Positional args fill dropdown fields first, then value inputs. This
    // mirrors how mixed blocks read left-to-right in the editor, e.g.
    // `looks.setEffect("ghost", 25)` or `operators.math("sqrt", 9)`.
    const inputs: Record<string, any> = {};
    let argIndex = 0;
    for (const name of fieldNames) {
      if (node.args[argIndex] !== undefined) {
        fields[name] = [String(this.literalValue(node.args[argIndex]))];
        argIndex += 1;
      }
    }
    for (const name of inputNames) {
      const spec = entry.inputs?.[name] as CatalogInputSpec;
      if (spec.type === 'substack') continue;
      // Variable and list references are stored as fields in Scratch JSON
      // even though they read as positional arguments in Fx source.
      if (spec.type === 'variable' || spec.type === 'list') {
        if (node.args[argIndex] === undefined)
          this.fail(`${node.name} requires a ${spec.type} name for ${name}`, node.loc);
        const refName = String(this.literalValue(node.args[argIndex]));
        const resolved = spec.type === 'list' ? ctx.resolveList(refName) : ctx.resolveValue(refName);
        if (!resolved || (spec.type === 'list' ? resolved.kind !== 'list' : resolved.kind !== 'var'))
          this.fail(`Unknown ${spec.type} ${JSON.stringify(refName)} for ${node.name}`, node.loc);
        fields[name] = [resolved.name, resolved.id];
        argIndex += 1;
        continue;
      }
      if (node.args[argIndex] !== undefined) {
        inputs[name] = this.buildInputForSpec(spec, node.args[argIndex], id);
        argIndex += 1;
      } else {
        inputs[name] = this.defaultInput(spec);
      }
    }

    ctx.target.blocks[id].inputs = inputs;
    ctx.target.blocks[id].fields = fields;
    this.reparentInputs(ctx, id, inputs);

    if (entry.stopBlock) {
      const stopOption = fields.STOP_OPTION ? fields.STOP_OPTION[0] : 'all';
      const hasNext = stopOption === 'other scripts in sprite' || stopOption === 'other scripts in stage';
      ctx.target.blocks[id].mutation = {
        tagName: 'mutation',
        hasnext: hasNext,
        children: [],
      };
    }

    return { id, kind: entry.kind, entry };
  }

  /** Emit a `procedures_set` block that assigns a custom block parameter. */
  emitProcedureSetBlock(
    ctx: Context,
    name: string,
    valueExpr: Node,
    parentId: string | null,
    booleanParam = false,
  ): string {
    const id = this.addBlock(ctx, {
      opcode: 'procedures_set',
      parent: parentId,
    });
    const paramId = this.addBlock(ctx, {
      opcode: booleanParam ? 'argument_reporter_boolean' : 'argument_reporter_string_number',
      shadow: true,
      parent: id,
      fields: { VALUE: [name, null] },
    });
    const value = this.buildInputForSpec({ type: 'any' }, valueExpr, id);
    ctx.target.blocks[id].inputs = { PARAM: [1, paramId], VALUE: value };
    ctx.target.blocks[id].fields = {};
    this.reparentInputs(ctx, id, ctx.target.blocks[id].inputs);
    return id;
  }

  /**
   * Emit an extendable block called with more arguments than it has inputs.
   * The first two arguments fill the block and every further argument wraps
   * the result so far in another copy, keeping left-associative order:
   * `operators.subtract(10, 3, 2)` is `(10 - 3) - 2`.
   * @param {Context} ctx
   * @param {object} node
   * @param {object} entry
   * @param {string|null} parentId
   */
  emitExtendableCall(ctx: Context, node: any, entry: CatalogEntry, parentId: string | null): any {
    const specs = entry.inputs || {};
    const inputNames = Object.keys(specs);
    if (Object.keys(entry.fields || {}).length || inputNames.length !== 2)
      this.fail(`Internal error: ${node.name} is marked extendable but is not a two-input block`, node.loc);

    const [first, second] = inputNames;
    // A chain position holds a reporter directly; boolean inputs take the
    // reporter without the shadow-value fallback.
    const chainInput = (spec: any, id: string) => (spec.type === 'boolean' ? [2, id] : [3, id, this.defaultPrim(spec)]);

    let id = this.addBlock(ctx, { opcode: entry.opcode, parent: parentId });
    let inputs: Record<string, any> = {
      [first as string]: this.buildInputForSpec(specs[first], node.args[0], id),
      [second as string]: this.buildInputForSpec(specs[second], node.args[1], id),
    };
    ctx.target.blocks[id].inputs = inputs;
    this.reparentInputs(ctx, id, inputs);

    for (let i = 2; i < node.args.length; i++) {
      const wrapId = this.addBlock(ctx, {
        opcode: entry.opcode,
        parent: parentId,
      });
      inputs = {
        [first]: chainInput(specs[first], id),
        [second]: this.buildInputForSpec(specs[second], node.args[i], wrapId),
      };
      ctx.target.blocks[wrapId].inputs = inputs;
      this.reparentInputs(ctx, wrapId, inputs);
      id = wrapId;
    }

    return { id, kind: entry.kind, entry };
  }

  emitListCall(ctx: Context, node: Node, listInfo: any, parentId: string | null): any {
    const method = node.segments[1];
    let spec = null;
    let canonical = method;
    for (const [name, entry] of Object.entries(LIST_OPS)) {
      if (name === method || (entry.aliases || []).includes(method)) {
        spec = entry;
        canonical = name;
        break;
      }
    }
    if (!spec)
      this.fail(`Unknown list operation ${JSON.stringify(method)} on list ${JSON.stringify(listInfo.name)}`, node.loc);

    const fields = { LIST: [listInfo.name, listInfo.id] };
    const id = this.addBlock(ctx, {
      opcode: spec.opcode,
      fields,
      parent: parentId,
    });
    spec.inputs.forEach((inputName: string, i: number) => {
      if (node.args[i] === undefined) {
        ctx.target.blocks[id].inputs[inputName] = [1, [4, '0']];
      } else {
        const specType = inputName === 'INDEX' ? { type: 'whole' } : { type: 'any' };
        ctx.target.blocks[id].inputs[inputName] = this.buildInputForSpec(specType, node.args[i], id);
      }
    });
    this.reparentInputs(ctx, id, ctx.target.blocks[id].inputs);
    void canonical;
    return { id, kind: spec.kind, entry: spec };
  }

  emitProcedureCall(ctx: Context, node: Node, fn: FunctionInfo, parentId: string | null): any {
    const id = this.addBlock(ctx, {
      opcode: 'procedures_call',
      parent: parentId,
    });
    const inputs: Record<string, any> = {};
    fn.argIds.forEach((argId: string, i: number) => {
      const param = fn.params[i];
      const spec = param.boolean ? { type: 'boolean' } : { type: 'any' };
      inputs[argId] =
        node.args[i] !== undefined ? this.buildInputForSpec(spec, node.args[i], id) : this.defaultInput(spec);
    });
    const mutation: Record<string, any> = {
      tagName: 'mutation',
      children: [],
      proccode: fn.proccode,
      argumentids: JSON.stringify(fn.argIds),
      warp: String(fn.warp),
    };
    if (fn.returns) mutation.returns = 'true';
    ctx.target.blocks[id].mutation = mutation;
    ctx.target.blocks[id].inputs = inputs;
    this.reparentInputs(ctx, id, inputs);
    return { id, kind: fn.returns ? 'reporter' : 'command', entry: {} };
  }

  // ------------------------------------------------------- input builders

  buildInputForSpec(spec: any, expr: Node | null, parentId: string | null): any {
    if (expr === undefined || expr === null) return this.defaultInput(spec);
    if (spec.type === 'menu') return this.menuInput(spec, expr, parentId);
    if (spec.type === 'broadcast') return this.broadcastInput(expr, parentId);
    if (spec.type === 'boolean') return this.booleanInput(this.ctx, expr, parentId);
    const desc = this.emitExpr(this.ctx, expr);
    return this.valueInput(desc, spec, parentId);
  }

  defaultInput(spec: any): any {
    if (spec.type === 'boolean') return [2, this.booleanLiteralBlock(this.ctx, true)];
    if (spec.type === 'menu') {
      const value = spec.default ?? '';
      const id = this.addBlock(this.ctx, {
        opcode: spec.menu,
        shadow: true,
        fields: { [spec.field]: [String(value)] },
      });
      return [1, id];
    }
    return [1, this.defaultPrim(spec)];
  }

  defaultPrim(spec: any): any {
    const prim = this.defaultPrimForType(spec.type);
    // Extensions declare the value a call falls back to when it omits an
    // argument; built-in catalog entries never set `default`.
    if (spec.default !== undefined && spec.default !== null) prim[1] = String(spec.default);
    return prim;
  }

  defaultPrimForType(type: string): any {
    switch (type) {
      case 'number':
        return [4, '0'];
      case 'positive':
        return [5, '0'];
      case 'whole':
        return [6, '0'];
      case 'integer':
        return [7, '0'];
      case 'angle':
        return [8, '90'];
      case 'color':
        return [9, '#000000'];
      case 'string':
        return [10, ''];
      default:
        return [10, ''];
    }
  }

  menuInput(spec: any, expr: Node | null, parentId: string | null): any {
    const value = this.literalValue(expr);
    const id = this.addBlock(this.ctx, {
      opcode: spec.menu,
      shadow: true,
      parent: parentId,
      fields: { [spec.field]: [String(value ?? spec.default ?? '')] },
    });
    return [1, id];
  }

  broadcastInput(expr: Node | null, parentId: string | null): any {
    const name = String(this.literalValue(expr));
    const id = this.broadcast(name);
    void parentId;
    return [1, [11, name, id]];
  }

  booleanInput(ctx: Context, expr: Node | null, parentId: string | null): any {
    const desc = this.emitExpr(ctx, expr);
    if (desc.k === 'block') {
      ctx.target.blocks[desc.id].parent = parentId;
      return [2, desc.id];
    }
    // Literal/primitive in boolean position: compare against "true".
    const id = this.addBlock(ctx, {
      opcode: 'operator_equals',
      parent: parentId,
    });
    ctx.target.blocks[id].inputs.OPERAND1 = [
      1,
      desc.k === 'prim' ? desc.prim : this.primForDesc(desc, { type: 'string' }),
    ];
    ctx.target.blocks[id].inputs.OPERAND2 = [1, [10, 'true']];
    return [2, id];
  }

  booleanLiteralBlock(ctx: Context, value: any): string {
    const id = this.addBlock(ctx, { opcode: 'operator_equals' });
    ctx.target.blocks[id].inputs.OPERAND1 = [1, [10, value ? 'true' : 'false']];
    ctx.target.blocks[id].inputs.OPERAND2 = [1, [10, 'true']];
    return id;
  }

  primForDesc(desc: any, spec: any): any {
    if (desc.k === 'var') return [12, desc.name, desc.id];
    if (desc.k === 'list') return [13, desc.name, desc.id];
    return this.defaultPrim(spec);
  }

  valueInput(desc: any, spec: any, parentId: string | null): any {
    if (desc.k === 'var') {
      return [3, [12, desc.name, desc.id], this.defaultPrim(spec)];
    }
    if (desc.k === 'list') {
      return [3, [13, desc.name, desc.id], this.defaultPrim(spec)];
    }
    if (desc.k === 'prim') {
      if (spec.type === 'color') return [1, [9, normalizeColor(desc.prim[1])]];
      if (spec.type === 'any') return [1, desc.prim];
      return [1, this.coercePrim(desc, spec)];
    }
    // block
    if (this.ctx.target.blocks[desc.id]) this.ctx.target.blocks[desc.id].parent = parentId;
    return [3, desc.id, this.defaultPrim(spec)];
  }

  coercePrim(desc: any, spec: any): any {
    const raw = desc.prim[1];
    if (spec.type === 'string') return [10, String(raw)];
    const num = Number(raw);
    const value = Number.isFinite(num) ? String(num) : '0';
    const typeNum = NUMBER_TYPES[spec.type] || 4;
    return [typeNum, value];
  }

  literalValue(expr: any): any {
    if (!expr) return '';
    switch (expr.type) {
      case 'String':
        return expr.value;
      case 'Number':
        return expr.value;
      case 'Boolean':
        return expr.value;
      case 'Identifier':
        return expr.name;
      default:
        return '';
    }
  }

  // ----------------------------------------------------- JSON extensions

  requireExtension(id: string, loc: any): void {
    if (!this.requiredExtensions.has(id)) this.requiredExtensions.set(id, loc);
  }

  jsonConstant(node: any): { ok: true; value: any } | { ok: false } {
    if (!node) return { ok: false };
    switch (node.type) {
      case 'Number':
        return Number.isFinite(node.value) ? { ok: true, value: node.value } : { ok: false };
      case 'String':
        return { ok: true, value: node.value };
      case 'Boolean':
        return { ok: true, value: node.value };
      case 'Null':
        return { ok: true, value: null };
      case 'Unary': {
        if (node.op !== '-') return { ok: false };
        const inner = this.jsonConstant(node.operand);
        if (!inner.ok || typeof inner.value !== 'number') return { ok: false };
        return { ok: true, value: -inner.value };
      }
      case 'ArrayLiteral': {
        const items = [];
        for (const item of node.items) {
          const value = this.jsonConstant(item);
          if (!value.ok) return { ok: false };
          items.push(value.value);
        }
        return { ok: true, value: items };
      }
      case 'ObjectLiteral': {
        const result: Record<string, any> = {};
        for (const entry of node.entries) {
          const value = this.jsonConstant(entry.value);
          if (!value.ok) return { ok: false };
          result[entry.key] = value.value;
        }
        return { ok: true, value: result };
      }
      default:
        return { ok: false };
    }
  }

  jsonBracketSegment(indexNode: any, loc: any): any {
    if (indexNode.type === 'String') return { kind: 'key', key: indexNode.value, loc: indexNode.loc ?? loc };
    if (indexNode.type === 'Number') return { kind: 'index', node: indexNode, loc: indexNode.loc ?? loc };
    if (indexNode.type === 'Unary' && indexNode.op === '-' && indexNode.operand?.type === 'Number')
      return { kind: 'index', node: indexNode, loc: indexNode.loc ?? loc };
    this.fail(
      'JSON brackets need a string or number literal; use json.get or json.arrayGet for a dynamic key or position.',
      indexNode.loc ?? loc,
    );
  }

  jsonKeyDesc(value: any): any {
    return { k: 'prim', prim: [10, String(value)] };
  }

  emitJsonCallDesc(ctx: Context, name: string, args: any[], loc: any, typedArgs: Set<number> = new Set()): any {
    const entry = this.catalog[name];
    if (!entry) this.fail(`JSON block ${name} is not available in this Fx build`, loc);
    this.requireExtension('json', loc);
    const specs = entry.inputs || {};
    const inputNames = Object.keys(specs);
    if (args.length > inputNames.length) this.fail(`${name} expects at most ${inputNames.length} argument(s)`, loc);
    const id = this.addBlock(ctx, { opcode: entry.opcode });
    const inputs: Record<string, any> = {};
    for (let index = 0; index < inputNames.length; index += 1) {
      const inputName = inputNames[index] as string;
      const spec = specs[inputName];
      const desc = args[index] ?? {
        k: 'prim',
        prim: this.defaultPrimForType(spec.type),
      };
      if (typedArgs.has(index) && desc.k === 'prim' && Array.isArray(desc.prim)) {
        // Keep literal number/string types; valueInput would coerce them to
        // the extension's declared string input and JSON would store text.
        inputs[inputName] = [1, desc.prim];
      } else {
        inputs[inputName] = this.valueInput(desc, spec, id);
      }
    }
    ctx.target.blocks[id].inputs = inputs;
    this.reparentInputs(ctx, id, inputs);
    return { k: 'block', id, kind: 'reporter', entry };
  }

  emitJsonGetDesc(ctx: Context, containerDesc: any, segment: any, loc: any): any {
    if (segment.kind === 'key')
      return this.emitJsonCallDesc(ctx, 'json.get', [this.jsonKeyDesc(segment.key), containerDesc], segment.loc ?? loc);
    const indexDesc = this.emitExpr(ctx, segment.node);
    return this.emitJsonCallDesc(ctx, 'json.arrayGet', [indexDesc, containerDesc], segment.loc ?? loc);
  }

  emitJsonSetDesc(ctx: Context, containerDesc: any, segment: any, valueDesc: any, loc: any): any {
    if (segment.kind === 'key')
      return this.emitJsonCallDesc(
        ctx,
        'json.set',
        [this.jsonKeyDesc(segment.key), valueDesc, containerDesc],
        segment.loc ?? loc,
        new Set([1]),
      );
    const indexDesc = this.emitExpr(ctx, segment.node);
    return this.emitJsonCallDesc(
      ctx,
      'json.arraySet',
      [valueDesc, indexDesc, containerDesc],
      segment.loc ?? loc,
      new Set([0]),
    );
  }

  emitJsonDeleteDesc(ctx: Context, containerDesc: any, segment: any, loc: any): any {
    if (segment.kind === 'key')
      return this.emitJsonCallDesc(
        ctx,
        'json.delete',
        [this.jsonKeyDesc(segment.key), containerDesc],
        segment.loc ?? loc,
      );
    const indexDesc = this.emitExpr(ctx, segment.node);
    return this.emitJsonCallDesc(ctx, 'json.arrayDelete', [indexDesc, containerDesc], segment.loc ?? loc);
  }

  emitJsonValueExpr(ctx: Context, node: any): any {
    if (node?.type === 'Boolean') {
      const id = this.booleanLiteralBlock(ctx, node.value);
      return { k: 'block', id, kind: 'boolean' };
    }
    return this.emitExpr(ctx, node);
  }

  emitJsonReadExpr(ctx: Context, node: any): any {
    if (node.type === 'Member' || node.type === 'Index') {
      this.requireExtension('json', node.loc);
      const base = this.emitJsonReadExpr(ctx, node.object);
      const segment =
        node.type === 'Member'
          ? { kind: 'key', key: node.property, loc: node.loc }
          : this.jsonBracketSegment(node.index, node.loc);
      return this.emitJsonGetDesc(ctx, base, segment, node.loc);
    }
    return this.emitExpr(ctx, node);
  }

  emitJsonLiteral(ctx: Context, node: any): any {
    this.requireExtension('json', node.loc);
    const constant = this.jsonConstant(node);
    if (constant.ok) return { k: 'prim', prim: [10, JSON.stringify(constant.value)] };

    if (node.type === 'ObjectLiteral') {
      const template: Record<string, any> = {};
      const dynamic: any[] = [];
      for (const entry of node.entries) {
        const value = this.jsonConstant(entry.value);
        if (value.ok) template[entry.key] = value.value;
        else {
          template[entry.key] = null;
          dynamic.push(entry);
        }
      }
      let current: any = { k: 'prim', prim: [10, JSON.stringify(template)] };
      for (const entry of dynamic) {
        const value = this.emitExpr(ctx, entry.value);
        current = this.emitJsonSetDesc(
          ctx,
          current,
          { kind: 'key', key: entry.key, loc: entry.keyLoc ?? node.loc },
          value,
          entry.value.loc ?? node.loc,
        );
      }
      return current;
    }

    const template: any[] = [];
    const dynamic: any[] = [];
    node.items.forEach((item: any, index: number) => {
      const value = this.jsonConstant(item);
      if (value.ok) template.push(value.value);
      else {
        template.push(null);
        dynamic.push({ item, index });
      }
    });
    let current: any = { k: 'prim', prim: [10, JSON.stringify(template)] };
    for (const entry of dynamic) {
      const value = this.emitExpr(ctx, entry.item);
      current = this.emitJsonSetDesc(
        ctx,
        current,
        {
          kind: 'index',
          node: {
            type: 'Number',
            value: entry.index + 1,
            loc: entry.item.loc,
          },
          loc: entry.item.loc ?? node.loc,
        },
        value,
        entry.item.loc ?? node.loc,
      );
    }
    return current;
  }

  jsonAssignPath(target: any): any {
    const path: any[] = [];
    let node = target;
    while (node && (node.type === 'Member' || node.type === 'Index')) {
      if (node.type === 'Member') path.unshift({ kind: 'key', key: node.property, loc: node.loc });
      else path.unshift(this.jsonBracketSegment(node.index, node.loc));
      node = node.object;
    }
    if (!node || node.type !== 'Identifier' || node.segments.length > 1)
      this.fail('JSON assignment needs a path on a declared variable', target.loc);
    return { root: node, path };
  }

  buildJsonSetPath(ctx: Context, containerDesc: any, path: any[], valueDesc: any, loc: any): any {
    if (path.length === 0) return valueDesc;
    const [head, ...rest] = path;
    if (rest.length === 0) return this.emitJsonSetDesc(ctx, containerDesc, head, valueDesc, loc);
    const child = this.emitJsonGetDesc(ctx, containerDesc, head, loc);
    const updated = this.buildJsonSetPath(ctx, child, rest, valueDesc, loc);
    return this.emitJsonSetDesc(ctx, containerDesc, head, updated, loc);
  }

  buildJsonDeletePath(ctx: Context, containerDesc: any, path: any[], loc: any): any {
    const [head, ...rest] = path;
    if (rest.length === 0) return this.emitJsonDeleteDesc(ctx, containerDesc, head, loc);
    const child = this.emitJsonGetDesc(ctx, containerDesc, head, loc);
    const updated = this.buildJsonDeletePath(ctx, child, rest, loc);
    return this.emitJsonSetDesc(ctx, containerDesc, head, updated, loc);
  }

  jsonRootVariable(ctx: Context, root: any, loc: any): any {
    const resolved = ctx.resolveValue(root.name);
    if (!resolved || resolved.kind !== 'var')
      this.fail(`JSON assignment needs a declared variable, not ${JSON.stringify(root.name)}`, loc);
    return resolved;
  }

  compileJsonAssign(ctx: Context, node: any): any {
    this.requireExtension('json', node.loc);
    const { root, path } = this.jsonAssignPath(node.target);
    const resolved = this.jsonRootVariable(ctx, root, root.loc);
    const rootDesc = { k: 'var', name: resolved.name, id: resolved.id };
    let valueDesc: any;
    if (node.op === '=') valueDesc = this.emitJsonValueExpr(ctx, node.value);
    else {
      let current = rootDesc;
      for (const segment of path) current = this.emitJsonGetDesc(ctx, current, segment, node.loc);
      const next = this.emitExpr(ctx, node.value);
      const opMap: Record<string, string> = {
        '+=': 'operators.add',
        '-=': 'operators.subtract',
        '*=': 'operators.multiply',
        '/=': 'operators.divide',
      };
      const opName = opMap[node.op];
      if (!opName) this.fail(`Unsupported JSON assignment operator ${JSON.stringify(node.op)}`, node.loc);
      const entry = this.catalog[opName];
      if (!entry) this.fail(`${opName} is not available in this Fx build`, node.loc);
      const id = this.addBlock(ctx, { opcode: entry.opcode });
      const specs = entry.inputs || {};
      const inputNames = Object.keys(specs);
      const inputs: Record<string, any> = {};
      if (inputNames[0]) inputs[inputNames[0]] = this.valueInput(current, specs[inputNames[0]], id);
      if (inputNames[1]) inputs[inputNames[1]] = this.valueInput(next, specs[inputNames[1]], id);
      ctx.target.blocks[id].inputs = inputs;
      this.reparentInputs(ctx, id, inputs);
      valueDesc = { k: 'block', id, kind: entry.kind || 'reporter', entry };
    }
    const updated = this.buildJsonSetPath(ctx, rootDesc, path, valueDesc, node.loc);
    const id = this.addBlock(ctx, {
      opcode: 'data_setvariableto',
      fields: { VARIABLE: [resolved.name, resolved.id] },
    });
    const inputs = { VALUE: this.valueInput(updated, { type: 'any' }, id) };
    ctx.target.blocks[id].inputs = inputs;
    this.reparentInputs(ctx, id, inputs);
    return id;
  }

  compileDelete(ctx: Context, node: any): any {
    this.requireExtension('json', node.loc);
    const { root, path } = this.jsonAssignPath(node.target);
    if (path.length === 0) this.fail('delete needs a JSON key or array position', node.loc);
    const resolved = this.jsonRootVariable(ctx, root, root.loc);
    const rootDesc = { k: 'var', name: resolved.name, id: resolved.id };
    const updated = this.buildJsonDeletePath(ctx, rootDesc, path, node.loc);
    const id = this.addBlock(ctx, {
      opcode: 'data_setvariableto',
      fields: { VARIABLE: [resolved.name, resolved.id] },
    });
    const inputs = { VALUE: this.valueInput(updated, { type: 'any' }, id) };
    ctx.target.blocks[id].inputs = inputs;
    this.reparentInputs(ctx, id, inputs);
    return id;
  }

  // -------------------------------------------------------- expressions

  emitExpr(ctx: Context, node: any): any {
    if (!node) return { k: 'prim', prim: [10, ''] };
    switch (node.type) {
      case 'Number':
        return { k: 'prim', prim: [4, String(node.value)] };
      case 'String':
        return { k: 'prim', prim: [10, node.value] };
      case 'Boolean':
        return { k: 'prim', prim: [10, node.value ? 'true' : 'false'] };
      case 'Identifier':
        return this.emitIdentifier(ctx, node);
      case 'Call': {
        const result = this.emitCall(ctx, node, null);
        if (result.ignored) return { k: 'prim', prim: result.prim, kind: result.kind };
        return { k: 'block', id: result.id, kind: result.kind };
      }
      case 'Binary':
        return this.emitBinary(ctx, node);
      case 'Unary':
        return this.emitUnary(ctx, node);
      case 'Null':
        this.fail('null is only valid inside a JSON literal', node.loc);
        break;
      case 'ObjectLiteral':
        return this.emitJsonLiteral(ctx, node);
      case 'ArrayLiteral':
        return this.emitJsonLiteral(ctx, node);
      case 'Member':
      case 'Index':
        return this.emitJsonReadExpr(ctx, node);
      default:
        this.fail(`Unsupported expression ${node.type}`, node.loc);
    }
    return null;
  }

  emitIdentifier(ctx: Context, node: Node): any {
    const sigil = /^(\$\$?)([A-Za-z_][A-Za-z0-9_]*)$/.exec(node.name);
    if (sigil) {
      const name = sigil[1] === '$$' ? 'tempvars.runtime' : 'tempvars.thread';
      const entry = this.catalog[name];
      if (!entry) this.fail('Temporary variables are not available in this Fx build', node.loc);
      const result = this.emitCatalogCall(
        ctx,
        {
          name,
          segments: name.split('.'),
          args: [{ type: 'String', value: sigil[2], loc: node.loc }],
          loc: node.loc,
        },
        entry,
        null,
      );
      return { k: 'block', id: result.id, kind: 'reporter' };
    }
    if (node.name.startsWith('$'))
      this.fail(`Invalid temporary variable reference ${JSON.stringify(node.name)}`, node.loc);
    if (node.segments.length > 1) this.fail(`Unexpected dotted name ${JSON.stringify(node.name)}`, node.loc);
    const resolved = ctx.resolveValue(node.name);
    if (!resolved) this.fail(`Unknown variable ${JSON.stringify(node.name)}`, node.loc);
    if (resolved.kind === 'param') {
      const id = this.addBlock(ctx, {
        opcode: resolved.param.boolean ? 'argument_reporter_boolean' : 'argument_reporter_string_number',
        fields: { VALUE: [resolved.param.name, null] },
      });
      return {
        k: 'block',
        id,
        kind: resolved.param.boolean ? 'boolean' : 'reporter',
      };
    }
    if (resolved.kind === 'var') return { k: 'var', name: resolved.name, id: resolved.id };
    return { k: 'list', name: resolved.name, id: resolved.id };
  }

  emitBinary(ctx: Context, node: Node): any {
    switch (node.op) {
      case '??': {
        const helper = this.defaultHelperName(ctx, node.loc);
        const result = this.emitCall(
          ctx,
          {
            type: 'Call',
            name: helper,
            segments: [helper],
            args: [node.left, node.right],
            loc: node.loc,
          },
          null,
        );
        return { k: 'block', id: result.id, kind: 'reporter' };
      }
      case 'and':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.and', null, node.left, node.right),
          kind: 'boolean',
        };
      case 'or':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.or', null, node.left, node.right),
          kind: 'boolean',
        };
      case '==':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.equals', null, node.left, node.right),
          kind: 'boolean',
        };
      case '<':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.lt', null, node.left, node.right),
          kind: 'boolean',
        };
      case '>':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.gt', null, node.left, node.right),
          kind: 'boolean',
        };
      case '!=':
        return this.emitNot(ctx, {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.equals', null, node.left, node.right),
        });
      case '<=':
        return this.emitNot(ctx, {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.gt', null, node.left, node.right),
        });
      case '>=':
        return this.emitNot(ctx, {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.lt', null, node.left, node.right),
        });
      case '+':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.add', null, node.left, node.right),
          kind: 'reporter',
        };
      case '-':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.subtract', null, node.left, node.right),
          kind: 'reporter',
        };
      case '*':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.multiply', null, node.left, node.right),
          kind: 'reporter',
        };
      case '/':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.divide', null, node.left, node.right),
          kind: 'reporter',
        };
      case '%':
        return {
          k: 'block',
          id: this.emitBinaryBlock(ctx, 'operators.mod', null, node.left, node.right),
          kind: 'reporter',
        };
      default:
        this.fail(`Unsupported operator ${JSON.stringify(node.op)}`, node.loc);
    }
    return null;
  }

  /**
   * Emit a catalog binary/boolean block, returning its id.
   * @param {string} catalogName
   * @param {string|null} parentId
   * @param {object} left
   * @param {object} right
   */
  emitBinaryBlock(ctx: Context, catalogName: string, parentId: string | null, left: any, right: any): any {
    const entry = this.catalog[catalogName];
    if (!entry) this.fail(`Internal error: missing catalog entry ${catalogName}`);
    const inputNames = Object.keys(entry.inputs || {});
    const id = this.addBlock(ctx, { opcode: entry.opcode, parent: parentId });
    const exprs = [left, right];
    inputNames.forEach((name, i) => {
      const spec = entry.inputs?.[name] as CatalogInputSpec;
      ctx.target.blocks[id].inputs[name] = this.buildInputForSpec(spec, exprs[i], id);
    });
    return id;
  }

  emitNot(ctx: Context, desc: any): any {
    const id = this.addBlock(ctx, { opcode: 'operator_not' });
    ctx.target.blocks[id].inputs.OPERAND = [2, desc.id];
    ctx.target.blocks[desc.id].parent = id;
    return { k: 'block', id, kind: 'boolean' };
  }

  emitUnary(ctx: Context, node: Node): any {
    if (node.op === 'not') {
      const operand = this.emitExpr(ctx, node.operand);
      if (operand.k === 'block') {
        const id = this.addBlock(ctx, { opcode: 'operator_not' });
        ctx.target.blocks[id].inputs.OPERAND = [2, operand.id];
        ctx.target.blocks[operand.id].parent = id;
        return { k: 'block', id, kind: 'boolean' };
      }
      const id = this.addBlock(ctx, { opcode: 'operator_not' });
      ctx.target.blocks[id].inputs.OPERAND = this.booleanInput(ctx, node.operand, id);
      return { k: 'block', id, kind: 'boolean' };
    }
    if (node.op === '-') {
      const id = this.addBlock(ctx, { opcode: 'operator_subtract' });
      ctx.target.blocks[id].inputs.NUM1 = [1, [4, '0']];
      ctx.target.blocks[id].inputs.NUM2 = this.buildInputForSpec({ type: 'number' }, node.operand, id);
      return { k: 'block', id, kind: 'reporter' };
    }
    this.fail(`Unsupported unary operator ${JSON.stringify(node.op)}`, node.loc);
    return null;
  }

  // ------------------------------------------------------------ assembly

  validateRequiredExtensions(): void {
    for (const [id, loc] of this.requiredExtensions) {
      if (this.extensionUrls[id] || this.configuredExtensions.has(id)) continue;
      const feature = optionalFeatureForExtension(id);
      const hint = feature
        ? ` Enable the ${feature.name} feature in the project config.`
        : ' Add it to project.extensions in the project config.';
      this.fail(`This project uses blocks from extension ${JSON.stringify(id)}, which is not loaded.${hint}`, loc);
    }
  }

  /**
   * Assemble project JSON from independently compiled target results.
   * This always runs fresh, including for fully cached builds.
   */
  assembleCompiledProject(results: CompiledTargetResult[]): {
    project: ProjectJson;
    assets: Map<string, Uint8Array>;
    sourceMap: SourceMap;
  } {
    const targets: ProjectTarget[] = [];
    const extensions = new Set<string>();
    const assets = new Map<string, Uint8Array>();
    const broadcasts = new Map<string, string>();
    const monitors: any[] = [];
    const sourceMap = createSourceMap();
    const seenBlockIds = new Set<string>();
    let stageTarget: ProjectTarget | null = null;

    // Default costumes register into this.assets.
    this.assets = assets;

    for (const result of results) {
      for (const [name, bytes] of result.assets) assets.set(name, bytes);
      for (const blockId of Object.keys(result.target.blocks)) {
        if (seenBlockIds.has(blockId)) this.fail(`Generated block id collision across targets: ${blockId}`);
        seenBlockIds.add(blockId);
      }
      for (const [blockId, location] of Object.entries(result.sourceMap.blocks)) {
        sourceMap.blocks[blockId] = location;
      }
      if (result.kind === 'stage') monitors.push(...result.monitors);
      for (const entry of result.broadcasts) broadcasts.set(entry.name, entry.id);

      // Copy only the fields assembly changes so cached targets stay intact.
      const target: ProjectTarget = {
        ...result.target,
        costumes: [...result.target.costumes],
        sounds: [...result.target.sounds],
        broadcasts: {},
      };
      if (target.isStage) this.ensureStageAssets(target);
      else this.ensureSpriteAssets(target);

      for (const block of Object.values(target.blocks)) {
        // Run-only blocks execute in the headless runner, not through an
        // extension, so they must not add an extension id to the project.
        if (this.runOnlyOpcodes.has(block.opcode) || block.opcode === 'fxRun_discard') continue;
        const ext = this.opcodeExtensions.get(block.opcode) || extensionForOpcode(block.opcode);
        if (ext) extensions.add(ext);
      }

      const serialized = this.serializeTarget(target);
      if (serialized.isStage) stageTarget = serialized;
      targets.push(serialized);
    }

    if (stageTarget) {
      for (const [name, id] of [...broadcasts.entries()].sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      )) {
        stageTarget.broadcasts[id] = name;
      }
    }

    // Sprites with an explicit layer keep it; others are ordered by declaration.
    targets.forEach((target, index) => {
      if (!target.isStage && (target.layerOrder === 0 || target.layerOrder == null)) {
        target.layerOrder = index;
      }
    });

    for (const id of this.configuredExtensions) extensions.add(id);

    const project: ProjectJson = {
      targets,
      monitors,
      extensions: Array.from(extensions).sort(),
      meta: { semver: '3.0.0', vm: '0.2.0', agent: '' },
    };

    const urls: Record<string, string> = {};
    for (const id of Object.keys(this.extensionUrls)) {
      if (extensions.has(id)) urls[id] = this.extensionUrls[id] as string;
    }
    // Include configured extensions even if no block references them yet.
    for (const id of Object.keys(this.extensionUrls)) {
      if (!project.extensions.includes(id)) project.extensions.push(id);
      urls[id] = this.extensionUrls[id] as string;
    }
    project.extensions.sort();
    if (Object.keys(urls).length) project.extensionURLs = urls;

    return { project, assets, sourceMap };
  }

  ensureStageAssets(target: ProjectTarget): void {
    if (target.costumes.length === 0) {
      const width = this.projectConfig.width || 480;
      const height = this.projectConfig.height || 360;
      const buffer = new TextEncoder().encode(blankSvg(width, height, true));
      const asset = this.registerAsset(buffer, 'svg');
      target.costumes.push({
        name: 'backdrop1',
        bitmapResolution: 1,
        dataFormat: 'svg',
        assetId: asset.assetId,
        md5ext: asset.md5ext,
        rotationCenterX: width / 2,
        rotationCenterY: height / 2,
      });
    }
  }

  ensureSpriteAssets(target: ProjectTarget): void {
    if (target.costumes.length === 0) {
      const buffer = new TextEncoder().encode(blankSvg(100, 100, false));
      const asset = this.registerAsset(buffer, 'svg');
      target.costumes.push({
        name: 'costume1',
        bitmapResolution: 1,
        dataFormat: 'svg',
        assetId: asset.assetId,
        md5ext: asset.md5ext,
        rotationCenterX: 50,
        rotationCenterY: 50,
      });
    }
  }

  serializeTarget(target: ProjectTarget): ProjectTarget {
    const base = {
      isStage: target.isStage,
      name: target.isStage ? 'Stage' : target.name,
      variables: target.variables,
      lists: target.lists,
      broadcasts: target.broadcasts,
      blocks: target.blocks,
      comments: target.comments,
      currentCostume: target.currentCostume ?? 0,
      costumes: target.costumes,
      sounds: target.sounds,
      volume: target.volume,
      layerOrder: target.layerOrder,
    };

    if (target.isStage) {
      return {
        ...base,
        tempo: 60,
        videoTransparency: 50,
        videoState: 'on',
        textToSpeechLanguage: null,
      };
    }
    return {
      ...base,
      visible: target.visible,
      x: target.x,
      y: target.y,
      size: target.size,
      direction: target.direction,
      draggable: target.draggable,
      rotationStyle: target.rotationStyle,
    };
  }
}

/**
 * Convenience helper: compile an AST (or source string) into project JSON.
 */
export function compile(ast: Node, options?: CompilerOptions) {
  return new Compiler(options).compile(ast);
}
