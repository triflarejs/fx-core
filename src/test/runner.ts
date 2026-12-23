/**
 * Test runner.
 *
 * Discovers test files, builds the project once, then runs each test in a
 * fresh headless PenguinMod VM. Actions drive the runtime; assertions read
 * project state through explicit `state.*` queries. The runner never prints:
 * it emits structured events for the terminal, JSON, JUnit, and editor
 * reporters.
 */
import { buildFromVirtualFs } from '../project-api.js';
import { CATALOG } from '../catalog.js';
import { loadConfigFrom, DEFAULT_TESTS } from '../config.js';
import { dirname, isInside, normalizePath, relativePath, resolvePath } from '../paths.js';
import { loadProjectCatalog } from '../project-catalog.js';
import { productVersion } from '../brand.js';
import { discoverTests } from './discover.js';
import { parseTests } from './parse.js';
import { loadProject } from '../runtime/types.js';
import { formatSourceLocation, locateBlock, locateRuntimeError, type SourceMap } from '../source-map.js';
import { installHostBlocks } from '../run/host-blocks.js';
import { normalizePromptInput } from '../prompt.js';

/** Exit codes returned by test runs. */
export const TEST_EXIT = {
  OK: 0,
  FAILED: 1,
  ERROR: 2,
  INTERRUPTED: 3,
  USAGE: 4,
};

/** A configuration or test-language problem. */
export class TestError extends Error {
  exitCode: number;
  hint?: string;
  diagnostics: any[];

  constructor(
    message: string,
    options: {
      cause?: unknown;
      exitCode?: number;
      hint?: string;
      diagnostics?: any[];
    } = {},
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'TestError';
    this.exitCode = options.exitCode ?? TEST_EXIT.ERROR;
    this.hint = options.hint;
    this.diagnostics = options.diagnostics ?? [];
  }
}

class AssertionFailure extends Error {
  details: any;
  constructor(details: any) {
    super(details.message);
    this.name = details.name ?? 'AssertionError';
    this.details = { name: this.name, ...details };
  }
}

class TimeoutFailure extends Error {
  constructor(timeout: number) {
    super(`Test timed out after ${timeout}ms`);
    this.name = 'TimeoutError';
  }
}

class ReturnSignal {
  value: any;
  constructor(value: any) {
    this.value = value;
  }
}

/**
 * Deterministic pseudo-random source for a run.
 * @param {number} seed
 * @returns {() => number} values in `[0, 1)`
 */
function mulberry32(seed: any) {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Source location of an AST node, defaulting unknown fields to null. */
function locOf(node: any) {
  const loc = node?.loc ?? {};
  return {
    file: loc.file ?? null,
    line: loc.line ?? null,
    column: loc.column ?? null,
  };
}

/** Whether a value is, or is entirely made of, a finite number. */
function isNumeric(value: any) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return false;
    const number = Number(trimmed);
    return !Number.isNaN(number);
  }
  return false;
}

/** Scratch-style truthiness: `"0"` and `""` are false. */
function truthy(value: any) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return isNumeric(value) ? Number(value) !== 0 : value !== '';
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

/** Compare like the VM's `Cast.compare`: numeric when both sides are. */
function compareValues(left: any, right: any) {
  if (isNumeric(left) && isNumeric(right)) {
    const a = Number(left);
    const b = Number(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const a = String(left).toLowerCase();
  const b = String(right).toLowerCase();
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Apply an ordered comparison operator to two already-evaluated values. */
function compareOperands(op: any, left: any, right: any) {
  switch (op) {
    case '==':
      return compareValues(left, right) === 0;
    case '!=':
      return compareValues(left, right) !== 0;
    case '<':
      return compareValues(left, right) < 0;
    case '<=':
      return compareValues(left, right) <= 0;
    case '>':
      return compareValues(left, right) > 0;
    case '>=':
      return compareValues(left, right) >= 0;
    default:
      throw new TestError(`Unsupported operator ${op} in a test`);
  }
}

/** Render a value for an assertion message. */
function formatValue(value: any) {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value);
}

/** Find a project variable by name and variable type, stage first. */
function findVariable(vm: any, name: any, type: any) {
  const stage = vm.runtime.getTargetForStage?.();
  const targets = [stage, ...vm.runtime.targets.filter((t: any) => !t.isStage)];
  for (const target of targets) {
    if (!target) continue;
    for (const variable of Object.values(target.variables ?? {}) as any[]) {
      if (variable.name === name && (variable.type ?? '') === type) return variable;
    }
  }
  return null;
}

/** Capture the mutable state `reset()` restores between tests. */
function snapshotVm(vm: any) {
  return vm.runtime.targets.map((target: any) => ({
    id: target.id,
    variables: Object.fromEntries(
      Object.entries(target.variables ?? {}).map(([id, variable]: any) => [
        id,
        Array.isArray(variable.value) ? [...variable.value] : variable.value,
      ]),
    ),
    x: target.x,
    y: target.y,
    direction: target.direction,
    visible: target.visible,
    size: target.size,
    currentCostume: target.currentCostume,
  }));
}

/** Restore a snapshot taken by {@link snapshotVm}. */
function restoreVm(vm: any, snapshot: any) {
  vm.stopAll();
  vm.runtime.threads = [];
  for (const saved of snapshot) {
    const target = vm.runtime.getTargetById(saved.id);
    if (!target) continue;
    for (const [id, value] of Object.entries(saved.variables)) {
      if (target.variables?.[id]) target.variables[id].value = Array.isArray(value) ? [...value] : value;
    }
    target.x = saved.x;
    target.y = saved.y;
    target.direction = saved.direction;
    target.visible = saved.visible;
    target.size = saved.size;
    target.currentCostume = saved.currentCostume;
  }
}

// ------------------------------------------------------------------ interpreter

/** Execution state for one test: bindings, VM, clocks and captures. */
function createScope({ vm, config, seed, capture, deadline, warnings, catalog, sourceMap }: any) {
  return {
    vm,
    config,
    seed,
    capture,
    deadline,
    warnings,
    catalog: catalog ?? {},
    sourceMap: sourceMap ?? null,
    progress: { ticks: 0 },
    vars: new Map(),
    functions: new Map(),
    broadcasts: new Set(),
    prompts: [] as any[],
    explicitFailure: null as any,
    endpointClient: null as any,
    promptHandler: null as any,
    stopRequested: false,
    lastErrorSource: null as any,
  };
}

/**
 * Abort the test once its wall-clock budget is spent.
 *
 * This is the only real-time mechanism in a test: `durationMs` is measurement,
 * while `step()` and everything it advances use simulated time.
 */
function checkDeadline(scope: any) {
  if (performance.now() > scope.deadline) throw new TimeoutFailure(scope.config.timeout);
}

/** Largest delay Node's timers accept; longer values fire immediately. */
const MAX_TIMER_DELAY = 2_147_483_647;

/** Await a promise without letting it outlive the test's timeout. */
async function waitForPromise(scope: any, promise: any) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_: any, reject: any) => {
        const armDeadline = () => {
          const remaining = scope.deadline - performance.now();
          if (remaining <= 0) {
            reject(new TimeoutFailure(scope.config.timeout));
            return;
          }
          // A timeout can exceed Node's timer range, so wake up early and
          // check the real deadline again instead of overflowing the delay.
          timer = setTimeout(armDeadline, Math.min(remaining, MAX_TIMER_DELAY));
        };
        armDeadline();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Scope for a function call or block: new cells, shared outer bindings. */
function childScope(scope: any) {
  // Copy bindings while sharing their cells; declarations and parameters get
  // new cells, while assignments to existing test variables reach the caller.
  return { ...scope, vars: new Map(scope.vars) };
}

/** Evaluate a test-language expression. */
async function evaluate(node: any, scope: any): Promise<any> {
  switch (node.type) {
    case 'Number':
    case 'String':
    case 'Boolean':
      return node.value;
    case 'ArrayLiteral': {
      const items: any[] = [];
      for (const item of node.items) items.push(await evaluate(item, scope));
      return items;
    }
    case 'Identifier': {
      if (scope.vars.has(node.name)) return scope.vars.get(node.name).value;
      throw new TestError(`Unknown name ${JSON.stringify(node.name)} in test expression`, {
        diagnostics: [locOf(node)],
      });
    }
    case 'Member': {
      const object: any = await evaluate(node.object, scope);
      if (object == null || !(node.property in Object(object)))
        throw new TestError(`Value has no property ${JSON.stringify(node.property)}`, { diagnostics: [locOf(node)] });
      return object[node.property];
    }
    case 'Unary': {
      const value = await evaluate(node.operand, scope);
      return node.op === 'not' ? !truthy(value) : -Number(value);
    }
    case 'Binary':
      return evaluateBinary(node, scope);
    case 'Call':
      return evaluateCall(node, scope);
    default:
      throw new TestError(`Unsupported expression ${node.type} in a test`, {
        diagnostics: [locOf(node)],
      });
  }
}

/** Evaluate a binary operator with short-circuiting for `and`/`or`. */
async function evaluateBinary(node: any, scope: any) {
  if (node.op === 'and') return truthy(await evaluate(node.left, scope)) && truthy(await evaluate(node.right, scope));
  if (node.op === 'or') return truthy(await evaluate(node.left, scope)) || truthy(await evaluate(node.right, scope));

  const left = await evaluate(node.left, scope);
  const right = await evaluate(node.right, scope);
  switch (node.op) {
    case '==':
    case '!=':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return compareOperands(node.op, left, right);
    case '+':
      return isNumeric(left) && isNumeric(right) ? Number(left) + Number(right) : String(left) + String(right);
    case '-':
      return Number(left) - Number(right);
    case '*':
      return Number(left) * Number(right);
    case '/':
      return Number(right) === 0 ? Infinity : Number(left) / Number(right);
    case '%': {
      const divisor = Number(right);
      if (divisor === 0) return NaN;
      const result = Number(left) % divisor;
      return result / divisor < 0 ? result + divisor : result;
    }
    default:
      throw new TestError(`Unsupported operator ${node.op} in a test`, {
        diagnostics: [locOf(node)],
      });
  }
}

/** Read a required argument from a call, failing with its location. */
function argument(node: any, index: any) {
  const value = node.args[index];
  if (value === undefined)
    throw new TestError(`Missing argument ${index + 1} for ${node.name}`, {
      diagnostics: [locOf(node)],
    });
  return value;
}

/** Call a shared test function, returning its value or 0. */
async function callTestFunction(node: any, scope: any) {
  const fn = scope.functions.get(node.name);
  const local = childScope(scope);
  for (const [index, param] of fn.params.entries())
    local.vars.set(param.name, {
      value: node.args[index] ? await evaluate(node.args[index], scope) : 0,
    });
  try {
    await executeStatements(fn.body, local);
  } catch (signal) {
    if (signal instanceof ReturnSignal) return signal.value;
    throw signal;
  }
  return 0;
}

/** Evaluate a test helper call, `state.*` query or project block call. */
async function evaluateCall(node: any, scope: any) {
  const segments = node.segments ?? String(node.name).split('.');
  if (segments[0] === 'state') return stateQuery(segments.slice(1), node, scope);

  if (scope.functions.has(node.name)) return callTestFunction(node, scope);
  const catalog = await callCatalogBlock(node, scope);
  if (catalog) return catalog.value;
  return callProjectProcedure(node, scope);
}

/** Stage first, then sprites: where a project block can be declared. */
function procedureTargets(vm: any) {
  const stage = vm.runtime.getTargetForStage?.();
  return [stage, ...vm.runtime.targets.filter((target: any) => !target.isStage)].filter(Boolean);
}

/**
 * Input block id. Compiled JSON stores `[type, id, ...]`; a VM-loaded project
 * stores `{name, block, shadow}`.
 */
function inputBlockId(input: any) {
  if (Array.isArray(input)) return input[1] ?? null;
  if (input && typeof input === 'object') return input.block ?? input.shadow ?? null;
  return null;
}

/** A text primitive block in the shape a VM-loaded project uses. */
function textBlock(id: any, value: any, parent: any) {
  return {
    id,
    opcode: 'text',
    next: null,
    parent,
    inputs: {},
    fields: { TEXT: { name: 'TEXT', value: String(value ?? '') } },
    shadow: true,
    topLevel: false,
  };
}

/** Find a custom block definition on one target by name and argument count. */
function findProcedure(target: any, name: any, arity: any) {
  const blocks = target?.blocks?._blocks ?? {};
  for (const block of Object.values(blocks) as any[]) {
    if (block.opcode !== 'procedures_definition' && block.opcode !== 'procedures_definition_return') continue;
    const protoId = inputBlockId(block.inputs?.custom_block);
    const proto = typeof protoId === 'string' ? blocks[protoId] : null;
    const mutation = proto?.mutation;
    if (!mutation) continue;
    let argIds;
    try {
      argIds = JSON.parse(mutation.argumentids ?? '[]');
    } catch {
      argIds = [];
    }
    if (argIds.length !== arity) continue;
    const proccode = String(mutation.proccode ?? '');
    if (proccode !== name && !proccode.startsWith(`${name} `)) continue;
    return {
      proccode,
      argIds,
      returns:
        block.opcode === 'procedures_definition_return' || mutation.returns === 'true' || mutation.returns === true,
    };
  }
  return null;
}

/** Names of the project's custom blocks, for error messages. */
function availableProcedures(vm: any) {
  const names = [];
  for (const target of procedureTargets(vm)) {
    const blocks = target.blocks?._blocks ?? {};
    for (const block of Object.values(blocks) as any[]) {
      if (block.opcode !== 'procedures_definition' && block.opcode !== 'procedures_definition_return') continue;
      const protoId = inputBlockId(block.inputs?.custom_block);
      const proto = typeof protoId === 'string' ? blocks[protoId] : null;
      const proccode = proto?.mutation?.proccode;
      if (!proccode) continue;
      names.push(target.isStage ? String(proccode) : `${target.getName()}.${proccode}`);
    }
  }
  return [...new Set(names)].sort();
}

/**
 * Resolve `score()` or `Player.score()` to a target and its definition.
 * A bare name must match exactly one target. Tests do not receive implicit
 * receivers, so ambiguity is an error rather than a guess.
 */
function resolveProcedure(node: any, scope: any) {
  const segments = node.segments ?? String(node.name).split('.');
  const name = segments.length > 1 ? segments.slice(1).join('.') : segments[0];
  const arity = node.args.length;

  if (segments.length > 1) {
    const wanted = segments[0];
    const target = procedureTargets(scope.vm).find(
      (candidate: any) => (candidate.isStage && /^stage$/i.test(wanted)) || candidate.getName?.() === wanted,
    );
    if (!target)
      throw new TestError(`No sprite named ${JSON.stringify(wanted)} in the project`, { diagnostics: [locOf(node)] });
    const procedure = findProcedure(target, name, arity);
    if (!procedure)
      throw new TestError(`No block named ${JSON.stringify(name)} with ${arity} argument(s) in ${wanted}`, {
        diagnostics: [locOf(node)],
      });
    return { target, procedure };
  }

  const found = [];
  for (const target of procedureTargets(scope.vm)) {
    const procedure = findProcedure(target, name, arity);
    if (procedure) found.push({ target, procedure });
  }
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    const owners = found.map(({ target }: any) => (target.isStage ? 'Stage' : target.getName()));
    throw new TestError(
      `Block ${JSON.stringify(name)} is declared by more than one target (${owners.join(
        ', ',
      )}); qualify it with the sprite name, as in ${owners[0]}.${name}(...)`,
      { diagnostics: [locOf(node)] },
    );
  }

  const available = availableProcedures(scope.vm);
  throw new TestError(
    `Unknown test action or project block ${JSON.stringify(node.name)}` +
      (available.length ? `. Available blocks: ${available.join(', ')}` : ''),
    { diagnostics: [locOf(node)] },
  );
}

/**
 * Call a project custom block and wait for it to finish.
 *
 * A returning block is wrapped in a temporary `set variable` script so its
 * value can be read from the VM, then the synthetic blocks and variable are
 * removed again.
 */
async function callProjectProcedure(node: any, scope: any) {
  const { target, procedure } = resolveProcedure(node, scope);
  const { vm } = scope;
  const blocks = target.blocks;
  if (!blocks?._blocks)
    throw new TestError('The project target has no blocks to call; rebuild the project', {
      diagnostics: [locOf(node)],
    });
  if (typeof vm.runtime._pushThread !== 'function')
    throw new TestError('This PenguinMod VM build cannot run project blocks from tests', {
      diagnostics: [locOf(node)],
    });

  const values: any[] = [];
  for (const arg of node.args) values.push(await evaluate(arg, scope));
  scope.progress.procedureCalls = (scope.progress.procedureCalls ?? 0) + 1;
  const stamp = `${String(target.id ?? 'target').replace(/[^A-Za-z0-9_]/g, '_')}_fxtest${scope.progress.procedureCalls}_${scope.progress.ticks}`;
  const callId = `${stamp}_call`;
  const synthetic: string[] = [callId];
  const inputs: Record<string, any> = {};
  procedure.argIds.forEach((argId: any, index: any) => {
    const argBlockId = `${stamp}_arg${index}`;
    synthetic.push(argBlockId);
    blocks._blocks[argBlockId] = textBlock(argBlockId, values[index], callId);
    inputs[argId] = { name: argId, block: argBlockId, shadow: argBlockId };
  });
  blocks._blocks[callId] = {
    id: callId,
    opcode: 'procedures_call',
    next: null,
    parent: null,
    inputs,
    fields: {},
    shadow: false,
    topLevel: true,
    x: 0,
    y: 0,
    mutation: {
      tagName: 'mutation',
      children: [],
      proccode: procedure.proccode,
      argumentids: JSON.stringify(procedure.argIds),
      warp: 'false',
      ...(procedure.returns ? { returns: 'true' } : {}),
    },
  };

  let setId = null;
  let varId = null;
  if (procedure.returns) {
    varId = `${stamp}_var`;
    const varName = `__fxTestReturn${scope.progress.procedureCalls}`;
    target.variables[varId] = {
      id: varId,
      name: varName,
      type: '',
      value: 0,
      isCloud: false,
    };
    setId = `${stamp}_set`;
    const valueShadowId = `${stamp}_value`;
    synthetic.push(setId, valueShadowId);
    blocks._blocks[valueShadowId] = textBlock(valueShadowId, '', setId);
    blocks._blocks[setId] = {
      id: setId,
      opcode: 'data_setvariableto',
      next: null,
      parent: null,
      inputs: {
        VALUE: { name: 'VALUE', block: callId, shadow: valueShadowId },
      },
      fields: {
        VARIABLE: {
          name: 'VARIABLE',
          value: varName,
          id: varId,
          variableType: '',
        },
      },
      shadow: false,
      topLevel: true,
      x: 0,
      y: 0,
    };
    blocks._blocks[callId].parent = setId;
  }

  try {
    const thread = vm.runtime._pushThread(setId ?? callId, target);
    if (!thread)
      throw new TestError(`Could not start ${JSON.stringify(node.name)} in the VM`, { diagnostics: [locOf(node)] });
    while (vm.runtime.threads.includes(thread)) await stepTicks(scope, 1);
    if (!procedure.returns) return 0;
    return varId ? (target.variables[varId]?.value ?? 0) : 0;
  } finally {
    for (const id of synthetic) delete blocks._blocks[id];
    if (varId) delete target.variables[varId];
  }
}

/** Find a target by the name used in front of an extension block. */
function findCallTarget(vm: any, name: any) {
  if (/^stage$/i.test(name)) return vm.runtime.getTargetForStage?.() ?? null;
  return vm.runtime.targets.find((target: any) => !target.isStage && target.getName?.() === name) ?? null;
}

/**
 * Find an exact `Sprite.procedure(...)` match, if the sprite declares one.
 * A qualified call prefers the project's block over a catalog entry with the
 * same name, so the catalog is only a fallback.
 */
function findQualifiedProcedure(node: any, scope: any) {
  const segments = node.segments ?? String(node.name).split('.');
  if (segments.length < 2) return null;
  const target = findCallTarget(scope.vm, segments[0]);
  if (!target) return null;
  const name = segments.slice(1).join('.');
  return findProcedure(target, name, node.args.length) ? { target, name } : null;
}

/**
 * Resolve `extension.block(...)` or `Sprite.extension.block(...)` to its
 * catalog entry and target. Returns null when the name is not an extension
 * block, leaving project-block resolution untouched.
 */
function resolveCatalogCall(node: any, scope: any, defaultTarget: any = null) {
  const segments = node.segments ?? String(node.name).split('.');
  if (findQualifiedProcedure(node, scope)) return null;
  let name;
  let targetName = null;
  if (segments.length === 2) {
    name = node.name;
  } else if (segments.length === 3) {
    name = `${segments[1]}.${segments[2]}`;
    targetName = segments[0];
  } else {
    return null;
  }
  const entry = scope.catalog?.[name] ?? CATALOG[name];
  if (!entry || !entry.opcode || (entry.runOnly && !String(entry.opcode).startsWith('fxRun_'))) return null;

  if (targetName == null)
    return {
      entry,
      target: defaultTarget ?? scope.vm.runtime.getTargetForStage?.(),
    };
  const target = findCallTarget(scope.vm, targetName);
  if (!target)
    throw new TestError(`No sprite named ${JSON.stringify(targetName)} in the project`, { diagnostics: [locOf(node)] });
  return { entry, target };
}

/** Write one catalog call into a target. */
async function buildCatalogCallBlock(node: any, entry: any, { target, scope, nextId }: any) {
  const blocks: any = target.blocks._blocks;
  const evaluated = new Map();
  const valueAt = async (index: any) => {
    if (index >= node.args.length) return undefined;
    if (!evaluated.has(index)) evaluated.set(index, await evaluate(node.args[index], scope));
    return evaluated.get(index);
  };
  const fieldNames = Object.keys(entry.fields || {});
  const inputNames = Object.keys(entry.inputs || {}).filter((name: any) => entry.inputs[name].type !== 'substack');
  const substackNames = Object.keys(entry.inputs || {}).filter((name: any) => entry.inputs[name].type === 'substack');
  if (node.args.length > fieldNames.length + inputNames.length)
    throw new TestError(`${node.name} expects at most ${fieldNames.length + inputNames.length} argument(s)`, {
      diagnostics: [locOf(node)],
    });
  if (node.body && substackNames.length === 0)
    throw new TestError(`${node.name} cannot take a block body`, {
      diagnostics: [locOf(node)],
    });
  if (node.else && substackNames.length < 2)
    throw new TestError(`${node.name} does not support an else branch`, {
      diagnostics: [locOf(node)],
    });

  const callId = nextId('call');
  const fields: Record<string, any> = {};
  let argIndex = 0;
  for (const name of fieldNames) {
    const declared = entry.fields[name];
    const fallback = Array.isArray(declared) ? declared[0] : declared;
    const value = argIndex < node.args.length ? await valueAt(argIndex) : fallback;
    fields[name] = { name, value: String(value ?? '') };
    argIndex += 1;
  }

  const inputs: Record<string, any> = {};
  for (const name of inputNames) {
    const spec = entry.inputs[name];
    const hasArg = argIndex < node.args.length;
    const value = hasArg ? await valueAt(argIndex) : (spec.default ?? '');
    if (spec.type === 'variable' || spec.type === 'list') {
      const refName = String(value ?? '');
      const variable = findVariable(scope.vm, refName, spec.type === 'list' ? 'list' : '');
      if (!variable)
        throw new TestError(`No ${spec.type} named ${JSON.stringify(refName)} in the project`, {
          diagnostics: [locOf(node)],
        });
      fields[name] = {
        name,
        value: variable.name,
        id: variable.id,
        variableType: variable.type ?? '',
      };
      argIndex += 1;
      continue;
    }

    const inputId = nextId('arg');
    if (spec.type === 'menu') {
      blocks[inputId] = {
        id: inputId,
        opcode: spec.menu,
        next: null,
        parent: callId,
        inputs: {},
        fields: {
          [spec.field]: {
            name: spec.field,
            value: String(value ?? spec.default ?? ''),
          },
        },
        shadow: true,
        topLevel: false,
      };
    } else {
      blocks[inputId] = textBlock(inputId, value, callId);
    }
    inputs[name] = { name, block: inputId, shadow: inputId };
    argIndex += 1;
  }

  blocks[callId] = {
    id: callId,
    opcode: entry.opcode,
    next: null,
    parent: null,
    inputs,
    fields,
    shadow: false,
    topLevel: false,
    x: 0,
    y: 0,
  };
  return callId;
}

/** Evaluate a catalog block's positional arguments for a host call. */
async function catalogArguments(node: any, entry: any, scope: any) {
  const values: any[] = [];
  for (const arg of node.args) values.push(await evaluate(arg, scope));
  const fieldNames = Object.keys(entry.fields || {});
  const inputNames = Object.keys(entry.inputs || {}).filter((name: any) => entry.inputs[name].type !== 'substack');
  const args: Record<string, any> = {};
  let argIndex = 0;
  for (const name of fieldNames) {
    const declared = entry.fields[name];
    const fallback = Array.isArray(declared) ? declared[0] : declared;
    args[name] = argIndex < values.length ? values[argIndex] : fallback;
    argIndex += 1;
  }
  for (const name of inputNames) {
    const spec = entry.inputs[name];
    args[name] = argIndex < values.length ? values[argIndex] : (spec.default ?? '');
    argIndex += 1;
  }
  return args;
}

/**
 * Run a catalog block with a test body by driving its branches directly.
 *
 * The VM normally executes a substack as blocks. A test body can contain test
 * statements (assertions, variable updates, stepping), so instead the test
 * interpreter runs the selected branch while the block keeps its loop state in
 * `util.stackFrame`. This keeps the whole test language available inside the
 * body.
 */
async function runCatalogSubstack(node: any, entry: any, target: any, scope: any) {
  const substackCount = Object.keys(entry.inputs || {}).filter(
    (name: any) => entry.inputs[name].type === 'substack',
  ).length;
  if (node.else && substackCount < 2)
    throw new TestError(`${node.name} does not support an else branch`, {
      diagnostics: [locOf(node)],
    });

  const { vm } = scope;
  const primitive = vm.runtime.getOpcodeFunction(entry.opcode);
  if (typeof primitive !== 'function')
    throw new TestError(`Block ${JSON.stringify(node.name)} is not available in this VM`, {
      diagnostics: [locOf(node)],
    });

  const stackFrame = {};
  let requested;
  let isLoop;
  const util = {
    target,
    runtime: vm.runtime,
    stackFrame,
    thread: { target, peekStackFrame: () => stackFrame },
    startBranch(branch: any, loop: any) {
      requested = Number(branch);
      isLoop = Boolean(loop);
    },
    yield() {},
  };
  const branches = [node.body, node.else];
  const previousTarget = scope.callTarget;
  scope.callTarget = target;

  try {
    for (;;) {
      checkDeadline(scope);
      requested = null;
      isLoop = false;
      const result = primitive(await catalogArguments(node, entry, scope), util);
      if (result && typeof result.then === 'function') {
        if (!scope.config.slow) {
          // The block already returned a promise; discard a later rejection so
          // it does not surface as an unhandled rejection after this error.
          result.catch(() => {});
          throw new TestError(`${node.name} is asynchronous and cannot use a test substack outside slow mode`, {
            diagnostics: [locOf(node)],
          });
        }
        await waitForPromise(scope, result);
      }
      if (requested == null) break;
      const body = branches[requested - 1];
      if (body) await executeStatements(body, scope);
      if (!isLoop) break;
    }
  } finally {
    scope.callTarget = previousTarget;
  }
  return { value: 0, kind: entry.kind ?? 'command' };
}

/**
 * Run a catalog block called from a test, or return null when the name is not
 * a catalog block.
 *
 * Test scripts are not compiled, so the block is written into the target's
 * block container as a temporary Scratch block and started as a thread, the
 * same way the VM runs a block from the editor. Reporter results are captured
 * through a temporary variable so they can be used in assertions.
 */
async function callCatalogBlock(node: any, scope: any, { asStatement = false }: any = {}) {
  const resolved = resolveCatalogCall(node, scope, scope.callTarget ?? null);
  if (!resolved) return null;
  const { entry, target } = resolved;

  const kind = entry.kind ?? 'command';
  if (kind === 'hat')
    throw new TestError(`${node.name} is an event and cannot be called`, {
      diagnostics: [locOf(node)],
    });
  if (asStatement && (kind === 'reporter' || kind === 'boolean'))
    throw new TestError(`${node.name} returns a value and cannot be used as a statement`, {
      diagnostics: [locOf(node)],
    });

  const { vm } = scope;
  const blocks = target?.blocks;
  if (!blocks?._blocks)
    throw new TestError('The project target has no blocks to call; rebuild the project', {
      diagnostics: [locOf(node)],
    });
  if (typeof vm.runtime.getOpcodeFunction === 'function' && !vm.runtime.getOpcodeFunction(entry.opcode))
    throw new TestError(
      entry.extension
        ? `Extension block ${JSON.stringify(node.name)} is not loaded; ` +
            `the project does not include extension ${JSON.stringify(entry.extension)}`
        : `Block ${JSON.stringify(node.name)} is not available in this VM`,
      {
        diagnostics: [locOf(node)],
      },
    );

  const fieldNames = Object.keys(entry.fields || {});
  const inputNames = Object.keys(entry.inputs || {}).filter((name: any) => entry.inputs[name].type !== 'substack');
  const substackNames = Object.keys(entry.inputs || {}).filter((name: any) => entry.inputs[name].type === 'substack');
  // Validate the call before either path evaluates an argument.
  if (node.args.length > fieldNames.length + inputNames.length)
    throw new TestError(`${node.name} expects at most ${fieldNames.length + inputNames.length} argument(s)`, {
      diagnostics: [locOf(node)],
    });
  if (node.body && substackNames.length === 0)
    throw new TestError(`${node.name} cannot take a block body`, {
      diagnostics: [locOf(node)],
    });
  if (node.else && substackNames.length < 2)
    throw new TestError(`${node.name} does not support an else branch`, {
      diagnostics: [locOf(node)],
    });
  if (substackNames.length > 0 && (node.body || node.else)) return runCatalogSubstack(node, entry, target, scope);

  scope.progress.extensionCalls = (scope.progress.extensionCalls ?? 0) + 1;
  const stamp = `fxtest_ext${scope.progress.extensionCalls}_${scope.progress.ticks}`.replace(/[^A-Za-z0-9_]/g, '_');
  const synthetic: string[] = [];
  let sequence = 0;
  const nextId = (label: any) => {
    const id = `${stamp}_${label}${sequence}`;
    sequence += 1;
    synthetic.push(id);
    return id;
  };

  let setId = null;
  let varId = null;
  // An untouched variable means the reporter finished without writing a value.
  const missingValue = {};
  try {
    const callId = await buildCatalogCallBlock(node, entry, {
      target,
      scope,
      nextId,
    });
    const callBlock = blocks._blocks[callId];

    // A reporter or boolean has to report into an input a thread can read back,
    // so wrap it in `set variable to` and inspect that variable afterwards.
    if (kind === 'reporter' || kind === 'boolean') {
      varId = nextId('var');
      const varName = `__fxTestExtension${scope.progress.extensionCalls}`;
      target.variables[varId] = {
        id: varId,
        name: varName,
        type: '',
        value: missingValue,
        isCloud: false,
      };
      setId = nextId('set');
      const valueShadowId = nextId('value');
      blocks._blocks[valueShadowId] = textBlock(valueShadowId, '', setId);
      blocks._blocks[setId] = {
        id: setId,
        opcode: 'data_setvariableto',
        next: null,
        parent: null,
        inputs: {
          VALUE: { name: 'VALUE', block: callId, shadow: valueShadowId },
        },
        fields: {
          VARIABLE: {
            name: 'VARIABLE',
            value: varName,
            id: varId,
            variableType: '',
          },
        },
        shadow: false,
        topLevel: true,
        x: 0,
        y: 0,
      };
      callBlock.topLevel = false;
      callBlock.parent = setId;
    }

    const thread = vm.runtime._pushThread(setId ?? callId, target);
    if (!thread)
      throw new TestError(`Could not start ${JSON.stringify(node.name)} in the VM`, { diagnostics: [locOf(node)] });
    while (vm.runtime.threads.includes(thread)) await stepTicks(scope, 1);
    if (kind !== 'reporter' && kind !== 'boolean') return { value: 0, kind };
    const reported = varId ? target.variables[varId]?.value : undefined;
    if (reported === missingValue)
      throw new TestError(`${node.name} finished without returning a value`, {
        diagnostics: [locOf(node)],
      });
    return { value: reported, kind };
  } finally {
    for (const id of synthetic) delete blocks._blocks[id];
    if (varId) delete target.variables[varId];
  }
}

/** Resolve a `state.*` assertion query against the VM. */
async function stateQuery(segments: any, node: any, scope: any) {
  const [query, property] = segments;
  const args = [];
  for (const arg of node.args) args.push(await evaluate(arg, scope));
  const { vm } = scope;

  if (segments.length > 2)
    throw new TestError(`Unknown state query state.${segments.join('.')}`, {
      diagnostics: [locOf(node)],
    });

  switch (query) {
    case 'variable': {
      const variable = findVariable(vm, String(args[0]), '');
      if (!variable)
        throw new TestError(`No variable named ${JSON.stringify(String(args[0]))} in the project`, {
          diagnostics: [locOf(node)],
        });
      return variable.value;
    }
    case 'list': {
      const variable = findVariable(vm, String(args[0]), 'list');
      if (!variable)
        throw new TestError(`No list named ${JSON.stringify(String(args[0]))} in the project`, {
          diagnostics: [locOf(node)],
        });
      const items = Array.isArray(variable.value) ? [...variable.value] : [];
      if (!property)
        return {
          length: items.length,
          items,
          itemAt: (index: any) => items[Number(index) - 1],
        };
      if (property === 'length') return items.length;
      if (property === 'items') return items;
      throw new TestError(`Unknown list property ${JSON.stringify(property)}`, {
        diagnostics: [locOf(node)],
      });
    }
    case 'sprite': {
      const name = String(args[0]);
      const target = vm.runtime.getSpriteTargetByName(name);
      if (!target)
        throw new TestError(`No sprite named ${JSON.stringify(name)} in the project`, {
          diagnostics: [locOf(node)],
        });
      const sprite = {
        name,
        x: target.x,
        y: target.y,
        direction: target.direction,
        visible: target.visible,
        size: target.size,
        costume: target.getCostumes?.()[target.currentCostume]?.name ?? null,
      };
      if (!property) return sprite;
      if (!(property in sprite))
        throw new TestError(`Unknown sprite property ${JSON.stringify(property)}`, {
          diagnostics: [locOf(node)],
        });
      return (sprite as Record<string, any>)[property];
    }
    case 'broadcasted':
      return scope.broadcasts.has(String(args[0]));
    case 'errors':
      return [...scope.capture.errors];
    case 'ticks':
      return scope.progress.ticks;
    default:
      throw new TestError(`Unknown state query state.${segments.join('.')}`, {
        diagnostics: [locOf(node)],
      });
  }
}

/** Run a list of test statements in order. */
async function executeStatements(statements: any, scope: any) {
  for (const statement of statements) {
    checkDeadline(scope);
    await executeStatement(statement, scope);
    if (scope.explicitFailure) throw new AssertionFailure(scope.explicitFailure);
  }
}

/** Run one statement node. */
async function executeStatement(node: any, scope: any) {
  switch (node.type) {
    case 'VarDecl':
      scope.vars.set(node.name, {
        value: node.init ? await evaluate(node.init, scope) : 0,
      });
      return;
    case 'FunctionDecl':
      scope.functions.set(node.name, node);
      return;
    case 'Assign': {
      if (!scope.vars.has(node.name))
        throw new TestError(`Unknown variable ${JSON.stringify(node.name)} in test`, { diagnostics: [locOf(node)] });
      const previous = scope.vars.get(node.name).value;
      const value = await evaluate(node.value, scope);
      const next =
        node.op === '='
          ? value
          : node.op === '+='
            ? isNumeric(previous) && isNumeric(value)
              ? Number(previous) + Number(value)
              : String(previous) + String(value)
            : node.op === '-='
              ? Number(previous) - Number(value)
              : node.op === '*='
                ? Number(previous) * Number(value)
                : Number(previous) / Number(value);
      scope.vars.get(node.name).value = next;
      return;
    }
    case 'If':
      if (truthy(await evaluate(node.cond, scope))) await executeStatements(node.then, scope);
      else if (node.else) await executeStatements(node.else, scope);
      return;
    case 'Repeat': {
      const count = Math.round(Number(await evaluate(node.count, scope)));
      for (let index = 0; index < count; index += 1) {
        checkDeadline(scope);
        await executeStatements(node.body, scope);
      }
      return;
    }
    case 'While':
      while (truthy(await evaluate(node.cond, scope))) {
        checkDeadline(scope);
        await executeStatements(node.body, scope);
      }
      return;
    case 'Forever':
      for (;;) {
        checkDeadline(scope);
        await executeStatements(node.body, scope);
      }
    case 'Return':
      throw new ReturnSignal(node.value ? await evaluate(node.value, scope) : 0);
    case 'Expect':
      await assertExpectation(node, scope);
      return;
    case 'BlockCall':
      await executeAction(node, scope);
      return;
    default:
      throw new TestError(`Unsupported statement ${node.type} in a test`, {
        diagnostics: [locOf(node)],
      });
  }
}

const COMPARISONS = {
  '==': 'to equal',
  '!=': 'not to equal',
  '>': 'to be greater than',
  '>=': 'to be at least',
  '<': 'to be less than',
  '<=': 'to be at most',
};

/** Throw a detailed `AssertionFailure` when an `expect` is not truthy. */
async function assertExpectation(node: any, scope: any) {
  let message = 'expected a truthy value';
  let expected;
  let received;
  let result;
  if (node.value.type === 'Binary' && (COMPARISONS as Record<string, string>)[node.value.op]) {
    // Evaluate each operand once so a side effect cannot change the values
    // reported after the comparison fails.
    received = await evaluate(node.value.left, scope);
    expected = await evaluate(node.value.right, scope);
    result = compareOperands(node.value.op, received, expected);
    message = `expected ${formatValue(received)} ${(COMPARISONS as Record<string, string>)[node.value.op]} ${formatValue(expected)}`;
  } else {
    result = await evaluate(node.value, scope);
  }
  if (truthy(result)) return;
  if (node.message) message = `${node.message}: ${message}`;

  throw new AssertionFailure({
    message,
    expected,
    received,
    ...locOf(node),
  });
}

/**
 * Advance simulated time by `count` frames.
 *
 * `runtime._step()` reads `currentMSecs`, so advancing it directly keeps
 * waits, timers and the tick counter deterministic and independent of the
 * real clock. Nothing here sleeps or waits on wall-clock time; the deadline
 * check is the only place real time can stop a run.
 */
async function stepTicks(scope: any, count: any) {
  for (let index = 0; index < count; index += 1) {
    checkDeadline(scope);
    try {
      scope.vm.runtime.currentMSecs += 1000 / scope.config.ticksPerSecond;
      scope.vm.runtime._step();
    } catch (error: any) {
      const source = locateRuntimeError(scope.sourceMap as SourceMap | null, scope.vm.runtime);
      scope.capture.errors.push(error?.message ?? String(error));
      scope.capture.errorSources.push(source);
      if (source) scope.lastErrorSource = source;
      // Test-level failures must escape the VM even when runtime errors are
      // allowed; only unexpected runtime errors follow failOnRuntimeError.
      if (
        error instanceof AssertionFailure ||
        error instanceof TimeoutFailure ||
        error instanceof TestError ||
        scope.config.failOnRuntimeError
      ) {
        if (error && typeof error === 'object' && source && !error.fxSource) error.fxSource = source;
        throw error;
      }
    }
    if (scope.explicitFailure) {
      const failure = scope.explicitFailure;
      const error = new AssertionFailure(failure);
      if (failure.source) (error as any).fxSource = failure.source;
      throw error;
    }
    scope.progress.ticks += 1;
    // Slow mode gives pending extension promises a chance to settle between
    // simulated frames. In normal mode, yield a real event-loop turn only when
    // a thread is actually waiting on a promise, so endpoint IPC and async
    // extension callbacks can complete without slowing synchronous ticks.
    const waitingOnPromise = (scope.vm.runtime.threads ?? []).some((thread: any) => thread && thread.status === 1);
    if (scope.config.slow) {
      await new Promise((resolve: any) => globalThis.setTimeout(resolve, 0));
    } else if (waitingOnPromise) {
      await new Promise((resolve: any) => {
        const setImmediateFn = (globalThis as any).setImmediate;
        if (typeof setImmediateFn === 'function') setImmediateFn(resolve);
        else globalThis.setTimeout(resolve, 0);
      });
    }
  }
}

/** Run a built-in test action, falling back to a project block call. */
async function executeAction(node: any, scope: any) {
  const name = (node.segments ?? [node.name]).join('.');
  const arg = (index: any) => evaluate(argument(node, index), scope);
  const { vm } = scope;

  switch (name) {
    case 'reset': {
      restoreVm(vm, scope.initial);
      scope.progress.ticks = 0;
      scope.broadcasts.clear();
      scope.capture.errors.length = 0;
      return;
    }
    case 'start':
      vm.greenFlag();
      return;
    case 'step':
      await stepTicks(scope, node.args.length ? Math.round(Number(await arg(0))) : 1);
      return;
    case 'broadcast': {
      const message = String(await arg(0));
      scope.broadcasts.add(message);
      vm.runtime.startHats('event_whenbroadcastreceived', {
        BROADCAST_OPTION: message,
      });
      return;
    }
    case 'broadcastAndWait': {
      const message = String(await arg(0));
      scope.broadcasts.add(message);
      const threads = vm.runtime.startHats('event_whenbroadcastreceived', {
        BROADCAST_OPTION: message,
      });
      // Only wait for the scripts this broadcast started. Other threads, such
      // as a `forever` loop launched by `start()`, keep running independently.
      while (Array.isArray(threads) && threads.some((thread: any) => vm.runtime.threads.includes(thread)))
        await stepTicks(scope, 1);
      return;
    }
    case 'click': {
      const clickedName = node.args.length ? String(await arg(0)) : null;
      const target = node.args.length ? vm.runtime.getSpriteTargetByName(clickedName) : null;
      if (node.args.length && !target)
        throw new TestError(`No sprite named ${JSON.stringify(clickedName)} to click`, { diagnostics: [locOf(node)] });
      if (!target) {
        vm.runtime.startHats('event_whenstageclicked');
        for (const sprite of vm.runtime.targets.filter((item: any) => !item.isStage))
          vm.runtime.startHats('event_whenthisspriteclicked', null, sprite);
      } else if (target.isStage) {
        vm.runtime.startHats('event_whenstageclicked', null, target);
      } else {
        vm.runtime.startHats('event_whenthisspriteclicked', null, target);
      }
      return;
    }
    case 'keyDown':
    case 'keyUp':
      vm.postIOData('keyboard', {
        key: String(await arg(0)),
        isDown: name === 'keyDown',
      });
      return;
    default: {
      // Anything that is not a built-in test action may be a test function, a
      // catalog block or a project block.
      if (scope.functions.has(node.name)) {
        await callTestFunction(node, scope);
        return;
      }
      const catalog = await callCatalogBlock(node, scope, {
        asStatement: true,
      });
      if (catalog) return;
      await callProjectProcedure(node, scope);
      return;
    }
  }
}

// ---------------------------------------------------------------- run one test

/** Trim a failure result to the fields a reporter needs. */
function toError(result: any) {
  return {
    name: result.name,
    message: result.message,
    file: result.file,
    line: result.line,
    column: result.column,
    expected: result.expected,
    received: result.received,
    ...(result.source ? { source: result.source } : {}),
  };
}

/** Network APIs tests may not use without an explicit opt-in. */
const EXTERNAL_IO_APIS = ['fetch', 'WebSocket'];

/**
 * Make network access fail clearly instead of reaching the host.
 *
 * The VM loads its own extension sources through `fetch`, so URLs the runner
 * already resolved for this project remain readable; every other HTTP request
 * is rejected. Extensions the user explicitly trusts still run with full Node
 * access, so this covers the VM's web APIs rather than containing code the
 * user chose to run. Every replaced property is restored after the test.
 */
export function installExternalIOGuard(
  extensionUrls: string[] = [],
  { label = 'this test', hint = 'Allow external network access for this call.' }: any = {},
) {
  const allowed = new Set(extensionUrls);
  for (const url of extensionUrls) {
    try {
      allowed.add(new URL(url).href);
    } catch {
      // Keep entries that cannot be parsed usable in their original form.
    }
  }
  const saved: any[] = [];
  const originalFetch = globalThis.fetch;
  const block = (name: any) => {
    throw new TestError(`External network access is blocked during ${label} (${name}). ${hint}`, {
      exitCode: TEST_EXIT.ERROR,
    });
  };

  if (typeof originalFetch === 'function') {
    saved.push(['fetch', Object.getOwnPropertyDescriptor(globalThis, 'fetch')]);
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async function guardedFetch(input: any, init: any) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
        const text = String(url ?? '');
        if (allowed.has(text) || /^(data|blob|file):/i.test(text)) return originalFetch.call(globalThis, input, init);
        return block('fetch');
      },
    });
  }

  for (const name of EXTERNAL_IO_APIS) {
    if (name === 'fetch') continue;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    if (!descriptor) continue;
    saved.push([name, descriptor]);
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: function blockedExternalIO() {
        block(name);
      },
    });
  }
  return () => {
    for (const [name, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  };
}

/** Run one test with external I/O blocked unless the user allowed it. */
async function runOneTest(options: any) {
  const restoreExternalIO = options.config.allowExternalIO
    ? () => {}
    : installExternalIOGuard(Object.values(options.extensionUrls ?? {}));
  try {
    return await runOneTestInVm(options);
  } finally {
    restoreExternalIO();
  }
}

/**
 * Run one test in a fresh VM and return its outcome.
 * @returns {Promise<object>} status, duration, ticks and any failure
 */
async function runOneTestInVm({
  test,
  helpers,
  sb3,
  config,
  seed,
  catalog,
  trustedExtensionUrls = [],
  allowedExtensionUrls = [],
  extensionSandboxModes = {},
  security,
  sourceMap = null,
  prompt = null,
  endpoint = null,
}: any) {
  const started = performance.now();
  const promptHandler: (message: string) => string | Promise<string> = prompt ?? (() => '');
  let finished = false;
  let vm;
  try {
    vm = await loadProject(sb3, {
      allowProjectExtensions: Boolean(config.allowProjectExtensions),
      trustedExtensionUrls,
      allowedExtensionUrls,
      extensionSandboxModes,
      security,
    });
  } catch (error: any) {
    // A VM or extension load failure is an execution error, not a failed
    // expectation, so it must not be counted as a test failure.
    return {
      name: test.name,
      status: 'error',
      durationMs: Math.round(performance.now() - started),
      ticks: 0,
      seed,
      error: {
        name: error?.name ?? 'ProjectLoadError',
        message: `could not load the project: ${error?.message ?? String(error)}`,
        ...locOf(test),
      },
      prompts: [],
      prints: [],
    };
  }
  vm.runtime.currentStepTime = 1000 / config.ticksPerSecond;
  // The sequencer refreshes this clock each frame; keep it on simulated time.
  vm.runtime.updateCurrentMSecs = () => {};

  const capture: {
    errors: string[];
    warnings: string[];
    errorSources: any[];
    prints: string[];
  } = {
    errors: [],
    warnings: [],
    errorSources: [],
    prints: [],
  };
  const originalError = console.error;
  const originalWarn = console.warn;
  const originalRandom = Math.random;
  const runtime = vm.runtime;
  const compileErrorEvent = runtime.constructor?.COMPILE_ERROR ?? 'COMPILE_ERROR';
  const onCompileError = (_target: any, error: any) => {
    capture.errors.push(error?.message ?? String(error));
    const blockId = error?.blockId ?? error?.block?.id ?? error?.block ?? error?.blockIdString;
    capture.errorSources.push(
      blockId
        ? locateBlock(sourceMap as SourceMap | null, String(blockId))
        : locateRuntimeError(sourceMap as SourceMap | null, runtime),
    );
  };
  runtime.on?.(compileErrorEvent, onCompileError);

  console.error = (...args) => {
    capture.errors.push(args.map(String).join(' '));
    capture.errorSources.push(locateRuntimeError(sourceMap as SourceMap | null, runtime));
  };
  console.warn = (...args) => capture.warnings.push(args.map(String).join(' '));
  Math.random = mulberry32(seed);

  const scope = createScope({
    vm,
    config,
    seed,
    capture,
    catalog,
    sourceMap,
    deadline: started + config.timeout,
    warnings: capture.warnings,
  });
  scope.promptHandler = promptHandler;
  scope.endpointClient = endpoint?.client ?? null;
  (scope as any).initial = snapshotVm(vm);

  const currentSource = () => locateRuntimeError(sourceMap as SourceMap | null, runtime);
  const failureFor = (name: string, line: string, source: any) => ({
    name,
    message: `${line}${source ? ` (at ${formatSourceLocation(source)})` : ''}`,
    ...(source
      ? {
          source,
          file: source.file,
          line: source.line,
          column: source.column,
        }
      : {}),
  });
  const recordPrompt = (message: string, answer: string) => {
    scope.prompts.push({ message, answer });
  };
  // Visible sprites show the question in a speech bubble: the VM emits SAY
  // with the question text and then QUESTION with an empty string.
  let lastSayText: string | null = null;
  let pendingSay = false;
  const onSay = (_target: any, _type: any, text: any) => {
    if (text != null) lastSayText = String(text);
    pendingSay = true;
  };
  runtime.on?.('SAY', onSay);
  const answerQuestion = (question: any) => {
    if (finished) return;
    // `null` clears the VM's question queue on stop/reset; it is not a prompt.
    if (question == null) {
      pendingSay = false;
      return;
    }
    const rawQuestion = typeof question === 'string' ? question : String(question?.question ?? '');
    const message = rawQuestion || (pendingSay ? (lastSayText ?? '') : '');
    pendingSay = false;
    let result: any;
    try {
      result = promptHandler(message);
    } catch (error: any) {
      const source = currentSource();
      capture.errors.push(error?.message ?? String(error));
      capture.errorSources.push(source);
      runtime.emit('ANSWER', '');
      return;
    }
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).then(
        (value: any) => {
          if (finished) return;
          const answer = String(value ?? '');
          recordPrompt(message, answer);
          runtime.emit('ANSWER', answer);
        },
        (error: any) => {
          if (finished) return;
          capture.errors.push(error?.message ?? String(error));
          capture.errorSources.push(currentSource());
          runtime.emit('ANSWER', '');
        },
      );
      return;
    }
    const answer = String(result ?? '');
    recordPrompt(message, answer);
    runtime.emit('ANSWER', answer);
  };
  runtime.on?.('QUESTION', answerQuestion);

  installHostBlocks(runtime, {
    print(line) {
      capture.prints.push(line);
    },
    warn(line) {
      capture.warnings.push(line);
    },
    error(line) {
      const source = currentSource();
      capture.errors.push(line);
      capture.errorSources.push(source);
      scope.explicitFailure ??= failureFor('RunError', line, source);
    },
    assertFailed(line) {
      const source = currentSource();
      capture.errors.push(line);
      capture.errorSources.push(source);
      scope.explicitFailure ??= failureFor('AssertionError', line, source);
    },
    prompt(message) {
      const raw: any = promptHandler(message);
      if (raw && typeof raw.then === 'function') return raw;
      const answer = String(raw ?? '');
      recordPrompt(message, answer);
      return answer;
    },
    promptAsyncError: () =>
      new TestError(
        'run.prompt needs a synchronous prompt in this runtime; use a synchronous prompt callback, or sensing.askAndWait for an async prompt',
        { diagnostics: [locOf(test)] },
      ),
    stop() {
      scope.stopRequested = true;
      try {
        vm.stopAll();
      } catch {
        // The VM may already be stopped.
      }
    },
    endpointCall(op, args) {
      if (!scope.endpointClient) {
        return JSON.stringify({
          ok: false,
          error: {
            code: 'unsupported',
            message: 'Endpoints are not available in this test',
          },
        });
      }
      return scope.endpointClient.call(op, args).then((result: any) => JSON.stringify(result));
    },
  });

  let status = 'passed';
  let failure: any = null;
  try {
    await executeStatements(helpers, scope);
    await executeStatements(test.body, scope);
    if (scope.explicitFailure) throw new AssertionFailure(scope.explicitFailure);
    // Work that finished within the budget still passes; only a late
    // completion that skipped the per-statement check is a timeout.
    checkDeadline(scope);
    if (config.failOnRuntimeError && capture.errors.length > 0) {
      const source = capture.errorSources.find(Boolean) ?? scope.lastErrorSource ?? null;
      throw new AssertionFailure({
        name: 'RuntimeError',
        message: `runtime error: ${capture.errors[0]}${source ? ` (at ${formatSourceLocation(source)})` : ''}`,
        ...(source
          ? {
              file: source.file,
              line: source.line,
              column: source.column,
              source,
            }
          : locOf(test)),
      });
    }
  } catch (error: any) {
    status = 'failed';
    if (error instanceof AssertionFailure) failure = toError(error.details);
    else if (error instanceof TimeoutFailure)
      failure = {
        name: 'TimeoutError',
        message: error.message,
        ...locOf(test),
      };
    else if (error instanceof TestError)
      failure = {
        name: 'TestLanguageError',
        message: (error as TestError).message,
        ...((error as TestError).diagnostics[0] ?? locOf(test)),
      };
    else {
      const source = error?.fxSource ?? scope.lastErrorSource ?? null;
      failure = {
        name: error?.name ?? 'Error',
        message: error?.message ?? String(error),
        ...(source
          ? {
              file: source.file,
              line: source.line,
              column: source.column,
              source,
            }
          : locOf(test)),
      };
    }
  } finally {
    finished = true;
    runtime.off?.('SAY', onSay);
    runtime.off?.('QUESTION', answerQuestion);
    runtime.off?.(compileErrorEvent, onCompileError);
    console.error = originalError;
    console.warn = originalWarn;
    Math.random = originalRandom;
    try {
      vm.stopAll();
    } catch {
      // A VM that failed to load has nothing to stop.
    }
  }

  return {
    name: test.name,
    status,
    durationMs: Math.round(performance.now() - started),
    ticks: scope.progress.ticks,
    seed,
    error: failure,
    prompts: scope.prompts,
    prints: capture.prints,
  };
}

// ---------------------------------------------------------------------- driver

/** One-line description of a failure, with its source location. */
function describeFailure(error: any) {
  if (!error) return '';
  const where = error.file && error.line ? `${error.file}:${error.line}:${error.column ?? 0}` : (error.file ?? '');
  const head = `${error.name}: ${error.message}`;
  return where ? `${head}\n ${where}` : head;
}

/**
 * Run project tests.
 *
 * @param {object} [options]
 * @param {string} [options.dir] project directory
 * @param {string[]} [options.files] explicit test files, relative to `cwd`
 * @param {string} [options.cwd] base for explicit files
 * @param {string} [options.filter] substring matched against file and test names
 * @param {Array<string|{name: string, file?: string}>} [options.testSelection] exact tests to run; takes precedence over `filter`
 * @param {object} [options.loaded] preloaded project config
 * @param {Record<string, object>} [options.catalog]
 * @param {Record<string, string>} [options.extensionUrls]
 * @param {number} [options.seed]
 * @param {number} [options.timeout]
 * @param {number} [options.ticksPerSecond]
 * @param {boolean} [options.failOnRuntimeError]
 * @param {boolean} [options.slow] run asynchronously so async extensions can finish
 * @param {boolean} [options.allowProjectExtensions] trust this project's extensions
 * @param {boolean} [options.allowExternalIO] allow network access during tests
 * @param {(event: object) => void} [options.onEvent]
 * @returns {Promise<object>}
 */
export async function runTests({
  fs,
  dir = '/',
  files,
  cwd: _cwd = '/',
  filter = '',
  testSelection = [],
  loaded: provided,
  catalog,
  extensionUrls,
  extensionState,
  security,
  seed,
  timeout,
  ticksPerSecond,
  failOnRuntimeError,
  slow,
  allowProjectExtensions = false,
  allowExternalIO = false,
  prompt,
  endpoint = null,
  onEvent = () => {},
}: any = {}) {
  if (!fs) throw new TestError('runTests needs a project filesystem');
  const started = performance.now();
  const startDate = new Date();
  const root = resolvePath('/', dir);
  const loaded = provided ?? loadConfigFrom(fs, root);
  const configDir = loaded.path ? dirname(loaded.path) : root;
  const settings = loaded.fx?.tests || { ...DEFAULT_TESTS };

  const config = {
    ...DEFAULT_TESTS,
    ...settings,
    seed: seed ?? settings.seed ?? DEFAULT_TESTS.seed,
    timeout: timeout ?? settings.timeout ?? DEFAULT_TESTS.timeout,
    ticksPerSecond: ticksPerSecond ?? settings.ticksPerSecond ?? DEFAULT_TESTS.ticksPerSecond,
    failOnRuntimeError: failOnRuntimeError ?? settings.failOnRuntimeError ?? DEFAULT_TESTS.failOnRuntimeError,
    slow: slow ?? settings.slow ?? DEFAULT_TESTS.slow,
    allowProjectExtensions: Boolean(allowProjectExtensions),
    allowExternalIO: Boolean(allowExternalIO),
  };

  const discovered = files?.length
    ? files.map((file: any) => {
        const absolute = resolvePath('/', file);
        return {
          file: absolute,
          relative: relativePath(root, absolute),
        };
      })
    : discoverTests(fs, { dir: root, pattern: settings.pattern });

  const result: any = {
    dir: root,
    seed: config.seed,
    version: productVersion(),
    startTime: startDate.toISOString(),
    durationMs: 0,
    files: [] as any[],
    tests: [] as any[],
    diagnostics: [] as any[],
    counts: {
      files: discovered.length,
      passedFiles: 0,
      failedFiles: 0,
      errorFiles: 0,
      tests: 0,
      passed: 0,
      failed: 0,
      errors: 0,
      pending: 0,
    },
    ok: false,
    exitCode: TEST_EXIT.OK,
  };

  onEvent({
    event: 'run-start',
    dir: root,
    seed: config.seed,
    version: result.version,
  });

  if (discovered.length === 0) {
    result.diagnostics.push({
      file: null,
      message: `No test files matched ${JSON.stringify(config.pattern)} under ${root}`,
    });
    result.exitCode = TEST_EXIT.ERROR;
    onEvent({ event: 'diagnostic', ...result.diagnostics[0] });
    result.durationMs = Math.round(performance.now() - started);
    onEvent({ event: 'run-end', result });
    return result;
  }

  const parsed = parseTests(
    discovered.map((entry: any) => ({
      file: entry.relative,
      source: fs.readText(entry.file),
    })),
  );
  if (parsed.diagnostics.length > 0) {
    result.diagnostics.push(...parsed.diagnostics);
    for (const diagnostic of parsed.diagnostics) onEvent({ event: 'diagnostic', ...diagnostic });
    result.exitCode = TEST_EXIT.ERROR;
    result.durationMs = Math.round(performance.now() - started);
    onEvent({ event: 'run-end', result });
    return result;
  }

  // Discovery happens before the build so reporters can show every selected
  // test as pending, then running, then completed. Exact selection takes
  // precedence over the substring filter, so a short test name cannot run
  // another test that happens to contain it.
  const normalizeSelectionFile = (file: string) => {
    const absolute = resolvePath(root, file);
    return isInside(root, absolute) ? relativePath(root, absolute) : normalizePath(file);
  };
  const selections = (Array.isArray(testSelection) ? testSelection : []).map((item: any) => {
    const raw = typeof item === 'string' ? { name: item } : (item ?? {});
    if (typeof raw.name !== 'string') throw new TestError('testSelection entries need a test name');
    const file = raw.file == null || raw.file === '' ? null : normalizeSelectionFile(String(raw.file));
    return { name: raw.name, file };
  });
  const useExactSelection = selections.length > 0;
  const needle = String(filter ?? '').toLowerCase();
  const matchesSelection = (file: string, test: string) => {
    const normalized = normalizePath(file);
    return selections.some(
      (entry: { name: string; file: string | null }) =>
        entry.name === test && (entry.file == null || entry.file === normalized),
    );
  };
  const wanted = (file: any, test: any) =>
    useExactSelection
      ? matchesSelection(file, test)
      : needle === '' || file.toLowerCase().includes(needle) || test.toLowerCase().includes(needle);
  onEvent({
    event: 'discovered',
    files: parsed.files
      .map((file: any) => ({
        file: file.file,
        tests: file.tests
          .filter((test: any) => wanted(file.file, test.name))
          .map((test: any) => ({ name: test.name, status: 'pending' })),
      }))
      .filter((file: any) => file.tests.length > 0),
  });

  let extensions: any = extensionState;
  if (!extensions) {
    try {
      extensions = await loadProjectCatalog({
        fs,
        configDir,
        loaded,
        security: security ?? loaded.fx?.security,
        trustedExtensions: [],
      });
    } catch (error: any) {
      result.diagnostics.push({
        file: null,
        message: error?.message ?? String(error),
      });
      onEvent({ event: 'diagnostic', ...result.diagnostics[0] });
      result.exitCode = TEST_EXIT.ERROR;
      result.durationMs = Math.round(performance.now() - started);
      onEvent({ event: 'run-end', result });
      return result;
    }
  }
  if (!extensions.extensionUrls && extensionUrls) {
    extensions = { ...extensions, extensionUrls };
  }
  if (!extensions.catalog && catalog) {
    extensions = { ...extensions, catalog };
  }
  for (const extension of extensions.extensions ?? []) {
    onEvent({
      event: 'extension',
      id: extension.id,
      sandboxMode: extension.sandboxMode,
      trusted: Boolean(extension.trusted),
      requiresUnsandboxed: Boolean(extension.requiresUnsandboxed),
    });
  }
  for (const warning of extensions.warnings ?? []) {
    result.diagnostics.push({ file: null, message: String(warning) });
    onEvent({ event: 'diagnostic', file: null, message: String(warning) });
  }

  let built;
  try {
    built = await buildFromVirtualFs({
      fs,
      loaded,
      options: { security },
      extensionResult: extensions,
      testPattern: settings.pattern,
      runMode: true,
    });
  } catch (error: any) {
    result.diagnostics.push({
      file: error.file ?? null,
      line: error.line ?? null,
      column: error.column ?? null,
      message: error.message,
    });
    onEvent({ event: 'diagnostic', ...result.diagnostics[0] });
    result.exitCode = TEST_EXIT.ERROR;
    result.durationMs = Math.round(performance.now() - started);
    onEvent({ event: 'run-end', result });
    return result;
  }

  for (const file of parsed.files) {
    const selected = file.tests.filter((test: any) => wanted(file.file, test.name));
    if (selected.length === 0) continue;

    const fileResult: any = {
      file: file.file,
      status: 'passed',
      durationMs: 0,
      tests: [],
    };
    const fileStart = performance.now();
    onEvent({ event: 'file-start', file: file.file });

    for (const test of selected) {
      onEvent({
        event: 'test-start',
        file: file.file,
        name: test.name,
        status: 'running',
      });
      let outcome;
      try {
        const trustedUrls = (extensions.extensions ?? [])
          .filter((entry: any) => entry.sandboxMode === 'unsandboxed' || entry.trusted)
          .map((entry: any) => extensions.extensionUrls?.[entry.id] ?? entry.dataUri ?? entry.url)
          .filter(Boolean);
        outcome = await runOneTest({
          test,
          helpers: file.helpers,
          sb3: built.sb3,
          config,
          seed: config.seed,
          catalog: extensions.catalog,
          extensionUrls: extensions.extensionUrls,
          trustedExtensionUrls: trustedUrls,
          allowedExtensionUrls: Object.values(extensions.extensionUrls ?? {}),
          extensionSandboxModes: Object.fromEntries(
            (extensions.extensions ?? [])
              .map((entry: any) => [
                extensions.extensionUrls?.[entry.id] ?? entry.dataUri ?? entry.url,
                entry.sandboxMode,
              ])
              .filter((entry: any) => entry[0]),
          ),
          security: security ?? loaded.fx?.security,
          sourceMap: built.sourceMap,
          prompt: normalizePromptInput(prompt) ?? (() => ''),
          endpoint,
        });
      } catch (error: any) {
        outcome = {
          name: test.name,
          status: 'error',
          durationMs: 0,
          ticks: 0,
          seed: config.seed,
          error: {
            name: error?.name ?? 'Error',
            message: error?.message ?? String(error),
            ...locOf(test),
          },
        };
      }
      fileResult.tests.push(outcome);
      result.counts.tests += 1;
      if (outcome.status === 'passed') result.counts.passed += 1;
      else if (outcome.status === 'failed') result.counts.failed += 1;
      else if (outcome.status === 'error') {
        result.counts.errors += 1;
        const diagnostic = {
          file: file.file,
          message: `${test.name}: ${outcome.error?.message ?? 'test execution failed'}`,
        };
        result.diagnostics.push(diagnostic);
        onEvent({ event: 'diagnostic', ...diagnostic });
      } else result.counts.pending += 1;
      onEvent({
        event: 'test-result',
        file: file.file,
        ...outcome,
      });
    }

    fileResult.durationMs = Math.round(performance.now() - fileStart);
    if (fileResult.tests.some((item: any) => item.status === 'error')) fileResult.status = 'error';
    else if (fileResult.tests.some((item: any) => item.status === 'failed')) fileResult.status = 'failed';
    result.files.push(fileResult);
    if (fileResult.status === 'passed') result.counts.passedFiles += 1;
    else if (fileResult.status === 'failed') result.counts.failedFiles += 1;
    else result.counts.errorFiles += 1;
    onEvent({
      event: 'file-result',
      file: file.file,
      status: fileResult.status,
      tests: fileResult.tests,
      durationMs: fileResult.durationMs,
    });
  }

  result.tests = result.files.flatMap((file: any) => file.tests);
  result.durationMs = Math.round(performance.now() - started);
  result.ok = result.counts.failed === 0 && result.counts.errors === 0 && result.counts.tests > 0;
  result.exitCode =
    result.counts.tests === 0 || result.counts.errors > 0
      ? TEST_EXIT.ERROR
      : result.counts.failed > 0
        ? TEST_EXIT.FAILED
        : TEST_EXIT.OK;
  if (result.counts.tests === 0)
    result.diagnostics.push({
      file: null,
      message: useExactSelection ? 'No tests matched the selected tests' : `No tests matched ${JSON.stringify(filter)}`,
    });

  onEvent({ event: 'run-end', result });
  return result;
}

/** Format one failure for reporters. */
export function formatFailure(error: any) {
  return describeFailure(error);
}
