/**
 * Public symbol and reference index for editors.
 *
 * Unlike `checkProject`, this module never mutates files or prints output. It
 * parses the project (including includes and libraries) and returns every
 * declaration with its resolved references, unresolved names and catalog
 * calls. Resolution mirrors the compiler and linter: parameters, target
 * variables and lists, stage globals, target functions, and test-file helpers.
 */
import { CATALOG, LIST_OPS } from './catalog.js';
import { DEFAULT_FX, DEFAULT_PROJECT, loadConfigFrom } from './config.js';
import type { ProjectFs } from './fs.js';
import { mountLibraries, resolveSourceEntries, type LibrariesOption, type ParseCache } from './source-resolution.js';
import { createProjectFileSet, projectRelativePath, type FileSet } from './project-files.js';
import { matchesTestPattern } from './test/pattern.js';
import { DEFAULT_TEST_PATTERN } from './test/pattern.js';
import { DEFAULT_RUN_PATTERN } from './run/pattern.js';

export type SymbolKind = 'stage' | 'sprite' | 'variable' | 'list' | 'function' | 'parameter' | 'test';

export type SymbolScope = 'global' | 'target' | 'function' | 'test' | 'file';

export interface SymbolLocation {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface SymbolReference extends SymbolLocation {
  name: string;
  kind: 'read' | 'write' | 'call' | 'hat' | 'include';
  target: string | null;
  container: string | null;
  segments?: string[];
  symbolIndex: number | null;
  symbolId: string | null;
  resolved: boolean;
  catalog: boolean;
  external: boolean;
  builtin: boolean;
}

export interface SymbolDefinition extends SymbolLocation {
  id: string;
  name: string;
  kind: SymbolKind;
  scope: SymbolScope;
  target: string | null;
  container: string | null;
  detail: string | null;
  references: SymbolReference[];
}

export interface ProjectInclude {
  file: string;
  line: number;
  column: number;
  path: string;
}

export interface ProjectAnalysis {
  files: string[];
  symbols: SymbolDefinition[];
  references: SymbolReference[];
  byName: Record<string, SymbolDefinition[]>;
  unresolved: SymbolReference[];
  includes: ProjectInclude[];
  diagnostics: Array<{
    severity: 'error' | 'warning';
    code: string;
    message: string;
    file: string | null;
    line: number | null;
    column: number | null;
  }>;
}

export interface AnalyzeProjectOptions {
  source?: string;
  sources?: Array<string | { path?: string; file?: string; text?: string; source?: string }>;
  path?: string;
  include?: string[];
  exclude?: string[];
  libraries?: LibrariesOption;
  testPattern?: string | null;
  runPattern?: string | null;
  useConfigFile?: boolean;
  projectConfig?: Record<string, any>;
  fxConfig?: Record<string, any>;
  catalog?: Record<string, any>;
  extensionCatalog?: Record<string, any>;
  declaredExtensions?: string[];
  parseCache?: ParseCache;
}

const TEST_ACTIONS = new Set(['reset', 'start', 'step', 'broadcast', 'broadcastAndWait', 'click', 'keyDown', 'keyUp']);

const LIST_METHODS = new Map<string, string>();
for (const [name, entry] of Object.entries(LIST_OPS)) {
  LIST_METHODS.set(name, name);
  for (const alias of entry.aliases ?? []) LIST_METHODS.set(alias, name);
}

const TEMP_SIGIL = /^\$\$?([A-Za-z_][A-Za-z0-9_]*)$/;

function locOfToken(loc: any, length = 1): SymbolLocation {
  const line = Number(loc?.line ?? 1);
  const column = Number(loc?.column ?? 1);
  return {
    file: String(loc?.file ?? '<input>'),
    line,
    column,
    endLine: line,
    endColumn: column + Math.max(0, length),
  };
}

function locOfNode(node: any, length = 1): SymbolLocation {
  return locOfToken(node?.loc, length);
}

interface TargetInfo {
  name: string;
  isStage: boolean;
  vars: Map<string, number>;
  lists: Map<string, number>;
  funcs: Map<string, number>;
}

interface TestFileInfo {
  file: string;
  vars: Map<string, number>;
  lists: Map<string, number>;
  funcs: Map<string, number>;
}

interface WalkState {
  file: string;
  target: TargetInfo | null;
  testScope: TestFileInfo | null;
  globals: TargetInfo | null;
  params: Map<string, number> | null;
  container: string | null;
  temps: Map<string, number>;
  testMode: boolean;
  allProjectFuncs: Map<string, number>;
}

interface IndexBuilder {
  symbols: SymbolDefinition[];
  references: SymbolReference[];
  includes: ProjectInclude[];
  catalog: Record<string, any>;
  declaredExtensions: Set<string>;
  extensionCatalogIds: Set<string>;
}

function addSymbol(
  builder: IndexBuilder,
  def: Omit<SymbolDefinition, 'id' | 'references' | 'endLine' | 'endColumn'> & {
    endLine?: number;
    endColumn?: number;
    length?: number;
  },
): number {
  const line = def.line;
  const column = def.column;
  const length = def.length ?? Math.max(1, def.name.length);
  const symbol: SymbolDefinition = {
    id: `sym_${builder.symbols.length + 1}`,
    ...def,
    endLine: def.endLine ?? line,
    endColumn: def.endColumn ?? column + length,
    references: [],
  };
  builder.symbols.push(symbol);
  return builder.symbols.length - 1;
}

function addReference(
  builder: IndexBuilder,
  state: WalkState,
  name: string,
  kind: SymbolReference['kind'],
  loc: any,
  {
    segments,
    symbolIndex = null,
    resolved = false,
    catalog = false,
    external = false,
    builtin = false,
  }: {
    segments?: string[];
    symbolIndex?: number | null;
    resolved?: boolean;
    catalog?: boolean;
    external?: boolean;
    builtin?: boolean;
  } = {},
): void {
  const range = locOfToken(loc, name.length);
  const symbol = symbolIndex != null ? builder.symbols[symbolIndex] : null;
  const reference: SymbolReference = {
    name,
    kind,
    ...range,
    target: state.target?.name ?? null,
    container: state.container,
    segments,
    symbolIndex,
    symbolId: symbol?.id ?? null,
    resolved: Boolean(resolved || symbol || catalog || builtin),
    catalog,
    external,
    builtin,
  };
  builder.references.push(reference);
  if (symbol) symbol.references.push(reference);
}

function resolveValue(state: WalkState, name: string, filter: 'var' | 'list' | null): number | null {
  if (filter !== 'list' && state.params?.has(name)) return state.params.get(name) as number;
  if (state.testScope) {
    if (filter !== 'list' && state.testScope.vars.has(name)) return state.testScope.vars.get(name) as number;
    if (filter !== 'var' && state.testScope.lists.has(name)) return state.testScope.lists.get(name) as number;
    return null;
  }
  const target = state.target;
  if (!target) return null;
  if (filter !== 'list' && target.vars.has(name)) return target.vars.get(name) as number;
  if (filter !== 'var' && target.lists.has(name)) return target.lists.get(name) as number;
  if (!target.isStage && state.globals) {
    if (filter !== 'list' && state.globals.vars.has(name)) return state.globals.vars.get(name) as number;
    if (filter !== 'var' && state.globals.lists.has(name)) return state.globals.lists.get(name) as number;
  }
  return null;
}

function resolveFunction(state: WalkState, name: string): number | null {
  if (state.testScope) {
    if (state.testScope.funcs.has(name)) return state.testScope.funcs.get(name) as number;
    if (state.allProjectFuncs.has(name)) return state.allProjectFuncs.get(name) as number;
    return null;
  }
  if (state.target?.funcs.has(name)) return state.target.funcs.get(name) as number;
  return null;
}

function resolveTemp(state: WalkState, name: string): number | null {
  return state.temps.has(name) ? (state.temps.get(name) as number) : null;
}

function isCatalogCall(builder: IndexBuilder, name: string): boolean {
  return Object.hasOwn(builder.catalog, name);
}

function addCallReference(builder: IndexBuilder, state: WalkState, node: any, name: string, segments: string[]): void {
  // List methods take precedence when the base is a declared list and the
  // method is not a catalog block, matching the compiler.
  if (segments.length === 2) {
    const method = LIST_METHODS.get(segments[1] as string);
    const listSymbol = resolveValue(state, segments[0] as string, 'list');
    if (listSymbol != null && (method || !isCatalogCall(builder, name))) {
      addReference(builder, state, segments[0] as string, 'call', node.loc, {
        segments,
        symbolIndex: listSymbol,
        resolved: true,
      });
      return;
    }
  }

  if (isCatalogCall(builder, name)) {
    addReference(builder, state, name, 'call', node.loc, {
      segments,
      resolved: true,
      catalog: true,
    });
    return;
  }

  if (segments.length === 3) {
    const short = `${segments[1]}.${segments[2]}`;
    if (isCatalogCall(builder, short)) {
      addReference(builder, state, name, 'call', node.loc, {
        segments,
        resolved: true,
        catalog: true,
      });
      return;
    }
  }

  if (state.testMode) {
    if (segments[0] === 'state' && segments.length >= 2) {
      addReference(builder, state, name, 'call', node.loc, {
        segments,
        resolved: true,
        builtin: true,
      });
      return;
    }
    if (segments.length === 1 && TEST_ACTIONS.has(segments[0] as string)) {
      addReference(builder, state, name, 'call', node.loc, {
        segments,
        resolved: true,
        builtin: true,
      });
      return;
    }
  }

  if (segments.length === 1) {
    const symbolIndex = resolveFunction(state, name);
    if (symbolIndex != null) {
      addReference(builder, state, name, 'call', node.loc, {
        segments,
        symbolIndex,
        resolved: true,
      });
      return;
    }
  }

  const prefix = segments.length > 1 ? segments[0] : null;
  const declared = Boolean(prefix && builder.declaredExtensions.has(prefix));
  const knownExtension = Boolean(prefix && builder.extensionCatalogIds.has(prefix));
  addReference(builder, state, name, 'call', node.loc, {
    segments,
    resolved: declared && knownExtension ? true : false,
    external: declared || knownExtension,
  });
}

function walkExpression(builder: IndexBuilder, expr: any, state: WalkState): void {
  if (!expr) return;
  switch (expr.type) {
    case 'Identifier': {
      const temp = TEMP_SIGIL.exec(String(expr.name ?? ''));
      if (temp) {
        const symbolIndex = resolveTemp(state, temp[1] as string);
        addReference(builder, state, String(expr.name), 'read', expr.loc, {
          symbolIndex,
          resolved: symbolIndex != null,
        });
        return;
      }
      if (Array.isArray(expr.segments) && expr.segments.length > 1) {
        const root = String(expr.segments[0]);
        const symbolIndex = resolveValue(state, root, null);
        addReference(builder, state, root, 'read', expr.loc, {
          segments: expr.segments,
          symbolIndex,
          resolved: symbolIndex != null,
        });
        return;
      }
      const symbolIndex = resolveValue(state, String(expr.name), null);
      addReference(builder, state, String(expr.name), 'read', expr.loc, {
        symbolIndex,
        resolved: symbolIndex != null,
      });
      return;
    }
    case 'Member':
      walkExpression(builder, expr.object, state);
      return;
    case 'Index':
      walkExpression(builder, expr.object, state);
      walkExpression(builder, expr.index, state);
      return;
    case 'Call': {
      const segments = (expr.segments ?? String(expr.name).split('.')).map(String);
      addCallReference(builder, state, expr, String(expr.name), segments);
      for (const arg of expr.args ?? []) walkExpression(builder, arg, state);
      return;
    }
    case 'Binary':
      walkExpression(builder, expr.left, state);
      walkExpression(builder, expr.right, state);
      return;
    case 'Unary':
      walkExpression(builder, expr.operand, state);
      return;
    case 'ArrayLiteral':
      for (const item of expr.items ?? []) walkExpression(builder, item, state);
      return;
    case 'ObjectLiteral':
      for (const entry of expr.entries ?? []) walkExpression(builder, entry.value, state);
      return;
    default:
      return;
  }
}

function rootIdentifier(node: any): any {
  let current = node;
  while (current && (current.type === 'Member' || current.type === 'Index')) {
    current = current.object;
    if (current?.type === 'Call') return null;
  }
  return current?.type === 'Identifier' ? current : null;
}

function walkAssign(builder: IndexBuilder, statement: any, state: WalkState): void {
  const target = statement.target;
  if (target && target.type !== 'Identifier') {
    const root = rootIdentifier(target);
    if (root) {
      const temp = TEMP_SIGIL.exec(String(root.name ?? ''));
      if (temp) {
        const symbolIndex = resolveTemp(state, temp[1] as string);
        addReference(builder, state, String(root.name), 'write', root.loc, {
          symbolIndex,
          resolved: symbolIndex != null,
        });
      } else {
        const symbolIndex = resolveValue(state, String(root.name), 'var');
        addReference(builder, state, String(root.name), 'write', root.loc, {
          symbolIndex,
          resolved: symbolIndex != null,
        });
      }
    }
    // Walk index expressions and member objects that are not the root.
    const visit = (node: any) => {
      if (!node) return;
      if (node.type === 'Index') {
        visit(node.object);
        walkExpression(builder, node.index, state);
      } else if (node.type === 'Member') {
        visit(node.object);
      }
    };
    visit(target);
    walkExpression(builder, statement.value, state);
    return;
  }
  const name = String(statement.name ?? target?.name ?? '');
  const temp = TEMP_SIGIL.exec(name);
  if (temp) {
    const symbolIndex = resolveTemp(state, temp[1] as string);
    addReference(builder, state, name, 'write', statement.loc, {
      symbolIndex,
      resolved: symbolIndex != null,
    });
  } else {
    const symbolIndex = resolveValue(state, name, 'var');
    addReference(builder, state, name, 'write', statement.loc, {
      symbolIndex,
      resolved: symbolIndex != null,
    });
  }
  walkExpression(builder, statement.value, state);
}

function walkStatements(builder: IndexBuilder, statements: any[], state: WalkState): void {
  for (const statement of statements ?? []) walkStatement(builder, statement, state);
}

function walkStatement(builder: IndexBuilder, node: any, state: WalkState): void {
  if (!node) return;
  switch (node.type) {
    case 'VarDecl':
      walkExpression(builder, node.init, state);
      break;
    case 'ListDecl':
      for (const item of node.items ?? []) walkExpression(builder, item, state);
      break;
    case 'TempVarDecl':
      walkExpression(builder, node.init, state);
      break;
    case 'If':
      walkExpression(builder, node.cond, state);
      walkStatements(builder, node.then, state);
      walkStatements(builder, node.else, state);
      break;
    case 'Repeat':
      walkExpression(builder, node.count, state);
      walkStatements(builder, node.body, state);
      break;
    case 'While':
      walkExpression(builder, node.cond, state);
      walkStatements(builder, node.body, state);
      break;
    case 'Forever':
      walkStatements(builder, node.body, state);
      break;
    case 'Return':
      walkExpression(builder, node.value, state);
      break;
    case 'Assign':
      walkAssign(builder, node, state);
      break;
    case 'Delete': {
      const root = rootIdentifier(node.target);
      if (root) {
        const symbolIndex = resolveValue(state, String(root.name), 'var');
        addReference(builder, state, String(root.name), 'write', root.loc, {
          symbolIndex,
          resolved: symbolIndex != null,
        });
      }
      const visit = (targetNode: any) => {
        if (!targetNode) return;
        if (targetNode.type === 'Index') {
          visit(targetNode.object);
          walkExpression(builder, targetNode.index, state);
        } else if (targetNode.type === 'Member') {
          visit(targetNode.object);
        }
      };
      visit(node.target);
      break;
    }
    case 'Expect':
      walkExpression(builder, node.value, state);
      break;
    case 'BlockCall': {
      const segments = (node.segments ?? String(node.name).split('.')).map(String);
      addCallReference(builder, state, node, String(node.name), segments);
      for (const arg of node.args ?? []) walkExpression(builder, arg, state);
      if (node.body) walkStatements(builder, node.body, state);
      if (node.else) walkStatements(builder, node.else, state);
      break;
    }
    default:
      break;
  }
}

function collectTempVars(builder: IndexBuilder, statements: any[], state: WalkState): void {
  const visit = (list: any[]) => {
    for (const node of list ?? []) {
      if (!node) continue;
      if (node.type === 'TempVarDecl') {
        if (!state.temps.has(node.name)) {
          const symbolIndex = addSymbol(builder, {
            name: String(node.name),
            kind: 'variable',
            scope: 'function',
            target: state.target?.name ?? null,
            container: state.container,
            detail: 'temporary',
            ...locOfNode(node, String(node.name).length),
          });
          state.temps.set(node.name, symbolIndex);
        }
      } else if (node.type === 'If') {
        visit(node.then);
        visit(node.else);
      } else if (node.type === 'Repeat' || node.type === 'While' || node.type === 'Forever') {
        visit(node.body);
      } else if (node.type === 'BlockCall') {
        visit(node.body);
        visit(node.else);
      }
    }
  };
  visit(statements);
}

function declareTargetItems(builder: IndexBuilder, items: any[], target: TargetInfo): Map<string, Map<string, number>> {
  const paramsByFunction = new Map<string, Map<string, number>>();
  for (const item of items) {
    if (item.type === 'VarDecl') {
      const index = addSymbol(builder, {
        name: String(item.name),
        kind: 'variable',
        scope: target.isStage ? 'global' : 'target',
        target: target.name,
        container: target.name,
        detail: item.cloud ? 'cloud' : null,
        ...locOfNode(item, String(item.name).length),
      });
      if (!target.vars.has(item.name)) target.vars.set(String(item.name), index);
    } else if (item.type === 'ListDecl') {
      const index = addSymbol(builder, {
        name: String(item.name),
        kind: 'list',
        scope: target.isStage ? 'global' : 'target',
        target: target.name,
        container: target.name,
        detail: null,
        ...locOfNode(item, String(item.name).length),
      });
      if (!target.lists.has(item.name)) target.lists.set(String(item.name), index);
    } else if (item.type === 'FunctionDecl') {
      const params = (item.params ?? [])
        .map((param: any) =>
          param.boolean ? `${param.name}: boolean` : param.type ? `${param.name}: ${param.type}` : String(param.name),
        )
        .join(', ');
      const detail = `(${params})${item.returns ? ' -> value' : ''}${item.warp ? ' warp' : ''}`;
      const index = addSymbol(builder, {
        name: String(item.name),
        kind: 'function',
        scope: target.isStage ? 'global' : 'target',
        target: target.name,
        container: target.name,
        detail,
        ...locOfNode(item, String(item.name).length),
      });
      if (!target.funcs.has(item.name)) target.funcs.set(String(item.name), index);
      const paramMap = new Map<string, number>();
      for (const param of item.params ?? []) {
        const paramIndex = addSymbol(builder, {
          name: String(param.name),
          kind: 'parameter',
          scope: 'function',
          target: target.name,
          container: String(item.name),
          detail: param.boolean ? 'boolean' : param.type ? String(param.type) : null,
          ...locOfNode(item, String(param.name).length),
        });
        paramMap.set(String(param.name), paramIndex);
      }
      paramsByFunction.set(String(item.name), paramMap);
    }
  }
  return paramsByFunction;
}

function declareTestHelpers(
  builder: IndexBuilder,
  file: string,
  helpers: any[],
  info: TestFileInfo,
): Map<string, Map<string, number>> {
  const paramsByFunction = new Map<string, Map<string, number>>();
  for (const item of helpers) {
    if (item.type === 'VarDecl') {
      const index = addSymbol(builder, {
        name: String(item.name),
        kind: 'variable',
        scope: 'file',
        target: null,
        container: file,
        detail: 'test helper',
        ...locOfNode(item, String(item.name).length),
      });
      if (!info.vars.has(item.name)) info.vars.set(String(item.name), index);
    } else if (item.type === 'ListDecl') {
      const index = addSymbol(builder, {
        name: String(item.name),
        kind: 'list',
        scope: 'file',
        target: null,
        container: file,
        detail: 'test helper',
        ...locOfNode(item, String(item.name).length),
      });
      if (!info.lists.has(item.name)) info.lists.set(String(item.name), index);
    } else if (item.type === 'FunctionDecl') {
      const index = addSymbol(builder, {
        name: String(item.name),
        kind: 'function',
        scope: 'file',
        target: null,
        container: file,
        detail: `(${(item.params ?? []).map((p: any) => p.name).join(', ')})`,
        ...locOfNode(item, String(item.name).length),
      });
      if (!info.funcs.has(item.name)) info.funcs.set(String(item.name), index);
      const paramMap = new Map<string, number>();
      for (const param of item.params ?? []) {
        const paramIndex = addSymbol(builder, {
          name: String(param.name),
          kind: 'parameter',
          scope: 'function',
          target: null,
          container: String(item.name),
          detail: param.boolean ? 'boolean' : param.type ? String(param.type) : null,
          ...locOfNode(item, String(param.name).length),
        });
        paramMap.set(String(param.name), paramIndex);
      }
      paramsByFunction.set(String(item.name), paramMap);
    }
  }
  return paramsByFunction;
}

function walkTargetItems(
  builder: IndexBuilder,
  items: any[],
  target: TargetInfo,
  globals: TargetInfo | null,
  paramsByFunction: Map<string, Map<string, number>>,
  allProjectFuncs: Map<string, number>,
): void {
  const baseState: WalkState = {
    file: '',
    target,
    testScope: null,
    globals,
    params: null,
    container: null,
    temps: new Map(),
    testMode: false,
    allProjectFuncs,
  };
  for (const item of items) {
    const state: WalkState = { ...baseState, temps: new Map() };
    if (item.type === 'VarDecl') {
      walkExpression(builder, item.init, state);
    } else if (item.type === 'ListDecl') {
      for (const value of item.items ?? []) walkExpression(builder, value, state);
    } else if (item.type === 'FunctionDecl') {
      state.container = String(item.name);
      state.params = paramsByFunction.get(String(item.name)) ?? new Map();
      collectTempVars(builder, item.body, state);
      walkStatements(builder, item.body, state);
    } else if (item.type === 'HatDecl') {
      state.container = null;
      collectTempVars(builder, item.body, state);
      for (const arg of item.event?.args ?? []) walkExpression(builder, arg, state);
      walkStatements(builder, item.body, state);
    }
  }
}

function walkTestFile(
  builder: IndexBuilder,
  file: string,
  ast: any,
  info: TestFileInfo,
  paramsByFunction: Map<string, Map<string, number>>,
  allProjectFuncs: Map<string, number>,
): void {
  const stateFor = (container: string | null): WalkState => ({
    file,
    target: null,
    testScope: info,
    globals: null,
    params: null,
    container,
    temps: new Map(),
    testMode: true,
    allProjectFuncs,
  });
  for (const item of ast.topItems ?? []) {
    const state = stateFor(info.file);
    if (item.type === 'VarDecl') {
      walkExpression(builder, item.init, state);
    } else if (item.type === 'ListDecl') {
      for (const value of item.items ?? []) walkExpression(builder, value, state);
    } else if (item.type === 'FunctionDecl') {
      state.container = String(item.name);
      state.params = paramsByFunction.get(String(item.name)) ?? new Map();
      collectTempVars(builder, item.body, state);
      walkStatements(builder, item.body, state);
    }
  }
  for (const test of ast.tests ?? []) {
    const state = stateFor(String(test.name));
    collectTempVars(builder, test.body, state);
    walkStatements(builder, test.body, state);
  }
}

function isRunFile(file: string, pattern: string | null): boolean {
  if (!pattern) return false;
  const relative = projectRelativePath(file);
  return matchesTestPattern(relative, pattern);
}

/**
 * Build a symbol and reference index for a project file set.
 * This function is synchronous and does not need the VM.
 */
export function analyzeProject(files: FileSet, options: AnalyzeProjectOptions = {}): ProjectAnalysis {
  const diagnostics: ProjectAnalysis['diagnostics'] = [];
  let fs: ProjectFs;
  let loaded: any;
  try {
    const created = createProjectFileSet(files);
    fs = mountLibraries(created.fs, options.libraries);
    loaded =
      options.useConfigFile === false
        ? {
            project: { ...DEFAULT_PROJECT },
            fx: { ...DEFAULT_FX },
            path: null,
          }
        : loadConfigFrom(fs, '/');
    if (options.projectConfig) loaded.project = { ...loaded.project, ...options.projectConfig };
    if (options.fxConfig) loaded.fx = { ...loaded.fx, ...options.fxConfig };
  } catch (error: any) {
    return {
      files: [],
      symbols: [],
      references: [],
      byName: {},
      unresolved: [],
      includes: [],
      diagnostics: [
        {
          severity: 'error',
          code: 'FX000',
          message: error?.message ?? String(error),
          file: error?.file ? projectRelativePath(String(error.file)) : null,
          line: error?.line ?? null,
          column: error?.column ?? null,
        },
      ],
    };
  }

  const testPattern =
    options.testPattern !== undefined
      ? options.testPattern
      : loaded.fx?.tests
        ? loaded.fx.tests.pattern
        : DEFAULT_TEST_PATTERN;
  const runPattern =
    options.runPattern !== undefined
      ? options.runPattern
      : loaded.fx?.run
        ? loaded.fx.run.pattern
        : DEFAULT_RUN_PATTERN;

  let entries: ReturnType<typeof resolveSourceEntries>;
  try {
    entries = resolveSourceEntries(
      fs,
      loaded,
      {
        source: options.source,
        sources: options.sources,
        path: options.path,
        include: options.include,
        exclude: options.exclude,
        testPattern,
        runPattern,
        includeTests: true,
        includeRuns: true,
      },
      options.parseCache,
    );
  } catch (error: any) {
    return {
      files: [],
      symbols: [],
      references: [],
      byName: {},
      unresolved: [],
      includes: [],
      diagnostics: [
        ...diagnostics,
        {
          severity: 'error',
          code: error?.code ?? 'FX000',
          message: error?.message ?? String(error),
          file: error?.file ? projectRelativePath(String(error.file)) : null,
          line: error?.line ?? null,
          column: error?.column ?? null,
        },
      ],
    };
  }

  const extensionCatalog = {
    ...CATALOG,
    ...(options.catalog ?? {}),
    ...(options.extensionCatalog ?? {}),
  };
  const extensionCatalogIds = new Set<string>();
  for (const name of Object.keys(options.extensionCatalog ?? {})) {
    if (name.includes('.')) extensionCatalogIds.add(name.slice(0, name.indexOf('.')));
  }
  const builder: IndexBuilder = {
    symbols: [],
    references: [],
    includes: [],
    catalog: extensionCatalog,
    declaredExtensions: new Set((options.declaredExtensions ?? []).map(String)),
    extensionCatalogIds,
  };

  const testFiles: Array<{ file: string; ast: any }> = [];
  const projectFiles: Array<{ file: string; ast: any }> = [];
  const runFiles: Array<{ file: string; ast: any }> = [];
  for (const entry of entries) {
    for (const include of entry.ast.includes ?? []) {
      const range = locOfToken(include.loc, String(include.path ?? '').length);
      builder.includes.push({
        file: range.file,
        line: range.line,
        column: range.column,
        path: String(include.path ?? ''),
      });
    }
    if ((entry.ast.tests ?? []).length > 0 || isTestPathFor(entry.file, testPattern)) testFiles.push(entry);
    else if (isRunFile(entry.file, runPattern)) runFiles.push(entry);
    else projectFiles.push(entry);
  }

  // Stage items include top-level items from every project source file.
  const stageItems: any[] = [];
  let stageDecl: any = null;
  const spriteGroups = new Map<string, { loc: any; items: any[]; partial: boolean }>();
  const spriteOrder: string[] = [];
  for (const { ast } of projectFiles) {
    if (ast.stage) {
      if (!stageDecl) stageDecl = ast.stage;
      stageItems.push(...(ast.stage.body ?? []));
    }
    if (ast.topItems?.length) stageItems.push(...ast.topItems);
    for (const sprite of ast.sprites ?? []) {
      let group = spriteGroups.get(String(sprite.name));
      if (!group) {
        group = {
          loc: sprite.loc,
          items: [],
          partial: Boolean(sprite.partial),
        };
        spriteGroups.set(String(sprite.name), group);
        spriteOrder.push(String(sprite.name));
      }
      group.items.push(...(sprite.body ?? []));
    }
  }

  const stageInfo: TargetInfo = {
    name: 'Stage',
    isStage: true,
    vars: new Map(),
    lists: new Map(),
    funcs: new Map(),
  };
  const spriteInfo = new Map<string, TargetInfo>();
  for (const name of spriteOrder) {
    spriteInfo.set(name, {
      name,
      isStage: false,
      vars: new Map(),
      lists: new Map(),
      funcs: new Map(),
    });
  }

  if (stageDecl) {
    addSymbol(builder, {
      name: 'Stage',
      kind: 'stage',
      scope: 'global',
      target: 'Stage',
      container: 'Stage',
      detail: null,
      ...locOfNode(stageDecl, 'Stage'.length),
    });
  }
  for (const name of spriteOrder) {
    const group = spriteGroups.get(name) as { loc: any };
    addSymbol(builder, {
      name,
      kind: 'sprite',
      scope: 'target',
      target: name,
      container: name,
      detail: null,
      ...locOfNode(group.loc, name.length),
    });
  }

  const projectTargetItems: Array<{
    target: TargetInfo;
    items: any[];
  }> = [];
  if (stageItems.length > 0 || stageDecl) projectTargetItems.push({ target: stageInfo, items: stageItems });
  for (const name of spriteOrder) {
    const info = spriteInfo.get(name) as TargetInfo;
    projectTargetItems.push({
      target: info,
      items: (spriteGroups.get(name) as { items: any[] }).items,
    });
  }

  const paramsByTarget = new Map<string, Map<string, Map<string, number>>>();
  for (const { target, items } of projectTargetItems) {
    paramsByTarget.set(target.name, declareTargetItems(builder, items, target));
  }

  const allProjectFuncs = new Map<string, number>();
  for (const { target } of projectTargetItems) {
    for (const [name, index] of target.funcs) {
      if (!allProjectFuncs.has(name)) allProjectFuncs.set(name, index);
    }
  }

  for (const { target, items } of projectTargetItems) {
    walkTargetItems(
      builder,
      items,
      target,
      target.isStage ? stageInfo : stageInfo,
      paramsByTarget.get(target.name) ?? new Map(),
      allProjectFuncs,
    );
  }

  // Run files are entry points merged with the stage at build time; their
  // refs resolve against the stage's symbols.
  for (const { file, ast } of runFiles) {
    const mergedItems = [...stageItems, ...(ast.topItems ?? [])];
    const tempState: WalkState = {
      file,
      target: stageInfo,
      testScope: null,
      globals: stageInfo,
      params: null,
      container: null,
      temps: new Map(),
      testMode: false,
      allProjectFuncs,
    };
    for (const item of ast.topItems ?? []) {
      const state = { ...tempState, temps: new Map() };
      if (item.type === 'VarDecl') walkExpression(builder, item.init, state);
      else if (item.type === 'FunctionDecl') {
        state.container = String(item.name);
        state.params = new Map<string, number>();
        // Function params in run files share names with project params; create
        // local symbols only when they were not declared with the stage.
        for (const param of item.params ?? []) {
          const symbolIndex = addSymbol(builder, {
            name: String(param.name),
            kind: 'parameter',
            scope: 'function',
            target: 'Stage',
            container: String(item.name),
            detail: param.boolean ? 'boolean' : param.type ? String(param.type) : null,
            ...locOfNode(item, String(param.name).length),
          });
          (state.params as Map<string, number>).set(String(param.name), symbolIndex);
        }
        collectTempVars(builder, item.body, state);
        walkStatements(builder, item.body, state);
      }
    }
    void mergedItems;
  }

  // Test files have their own helper scope.
  for (const { file, ast } of testFiles) {
    const info: TestFileInfo = {
      file,
      vars: new Map(),
      lists: new Map(),
      funcs: new Map(),
    };
    for (const test of ast.tests ?? []) {
      addSymbol(builder, {
        name: String(test.name),
        kind: 'test',
        scope: 'file',
        target: null,
        container: file,
        detail: null,
        ...locOfNode(test, String(test.name).length),
      });
    }
    const paramsByFunction = declareTestHelpers(builder, file, ast.topItems ?? [], info);
    walkTestFile(builder, file, ast, info, paramsByFunction, allProjectFuncs);
  }

  const byName: Record<string, SymbolDefinition[]> = {};
  for (const symbol of builder.symbols) {
    (byName[symbol.name] ??= []).push(symbol);
  }
  const unresolved = builder.references.filter((reference) => !reference.resolved && !reference.catalog);

  return {
    files: entries.map((entry) => projectRelativePath(entry.file)),
    symbols: builder.symbols,
    references: builder.references,
    byName,
    unresolved,
    includes: builder.includes,
    diagnostics,
  };
}

function isTestPathFor(file: string, pattern: string | null): boolean {
  if (!pattern) return false;
  const relative = projectRelativePath(file);
  return matchesTestPattern(relative, pattern);
}
