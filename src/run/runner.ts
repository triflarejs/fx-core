/**
 * Run runner.
 *
 * A project run reuses the headless PenguinMod VM from testing, but
 * its job is to execute project code rather than to assert on it. The run file
 * is merged into an in-memory build so the compiler checks the entry point and
 * every block it calls; the VM then starts `main` and steps until the scripts
 * it started have finished.
 */
import { buildFromVirtualFs } from '../project-api.js';
import { loadProject } from '../runtime/types.js';
import type { ProjectFs } from '../fs.js';
import { dirname, relativePath, resolvePath } from '../paths.js';
import { loadConfigFrom, DEFAULT_RUN } from '../config.js';
import { discoverSources } from '../project.js';
import { DEFAULT_TEST_PATTERN } from '../test/discover.js';
import { discoverRuns } from './discover.js';
import { loadProjectCatalog } from '../project-catalog.js';
import { productVersion } from '../brand.js';
import { installExternalIOGuard } from '../test/runner.js';
import { parseRuns } from './parse.js';
import { formatSourceLocation, locateBlock, locateRuntimeError, type SourceMap } from '../source-map.js';
import { fail } from './endpoints/result.js';
import type { RunEndReason, RunMode } from './endpoints/types.js';
import { installHostBlocks } from './host-blocks.js';
import { normalizePromptInput } from '../prompt.js';

/** Exit codes returned by project runs. */
export const RUN_EXIT = {
  OK: 0,
  FAILED: 1,
  ERROR: 2,
  INTERRUPTED: 3,
  USAGE: 4,
};

/** A configuration, parsing or execution problem with the run itself. */
export class RunError extends Error {
  exitCode: number;
  hint?: string;
  file: string | null;
  line: number | null;
  column: number | null;

  constructor(
    message: string,
    options: {
      cause?: unknown;
      exitCode?: number;
      hint?: string;
      file?: string | null;
      line?: number | null;
      column?: number | null;
    } = {},
  ) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'RunError';
    this.exitCode = options.exitCode ?? RUN_EXIT.ERROR;
    this.hint = options.hint;
    this.file = options.file ?? null;
    this.line = options.line ?? null;
    this.column = options.column ?? null;
  }
}

class RunTimeoutError extends Error {
  exitCode?: number;
  constructor(timeout: number) {
    super(`Run timed out after ${timeout}ms`);
    this.name = 'TimeoutError';
  }
}

/**
 * Read one line for `run.prompt`.
 *
 * Standard input does not exist in a browser or a worker, so the core has no
 * built-in blocking reader. Pass `prompt` to `runRuns` to supply one (an input
 * dialog, a queued test answer, an RPC round trip), or call
 * {@link setRunPrompt} once for a process-wide default.
 */
export type RunPrompt = (message: string) => string;

let defaultRunPrompt: RunPrompt | null = null;

/** Install a default `run.prompt` implementation for this realm. */
export function setRunPrompt(prompt: RunPrompt | null): void {
  defaultRunPrompt = prompt ?? null;
}

/** Read one line, failing with an actionable message when no prompt exists. */
export function readStdinLine(): string {
  if (defaultRunPrompt) return defaultRunPrompt('');
  throw new RunError('run.prompt needs an input source; pass a prompt() option or call setRunPrompt()', {
    exitCode: RUN_EXIT.ERROR,
  });
}

function defaultPrompt(message: string, _options?: any): string {
  if (defaultRunPrompt) return defaultRunPrompt(message);
  throw new RunError('run.prompt needs an input source; pass a prompt() option or call setRunPrompt()', {
    exitCode: RUN_EXIT.ERROR,
  });
}

/** Deterministic pseudo-random source for a run. */
function mulberry32(seed: any) {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Input block id for the shapes a compiled and a loaded project use. */
function inputBlockId(input: any) {
  if (Array.isArray(input)) return input[1] ?? null;
  if (input && typeof input === 'object') return input.block ?? input.shadow ?? null;
  return null;
}

/** Find the compiled `main` procedure on the stage, if it exists. */
function findMainProcedure(target: any) {
  const blocks = target?.blocks?._blocks ?? {};
  for (const block of Object.values(blocks) as any[]) {
    if (block.opcode !== 'procedures_definition' && block.opcode !== 'procedures_definition_return') continue;
    const protoId = inputBlockId(block.inputs?.custom_block);
    const proto = typeof protoId === 'string' ? blocks[protoId] : null;
    const mutation = proto?.mutation;
    if (String(mutation?.proccode ?? '') !== 'main') continue;
    return {
      proccode: 'main',
      argumentids: '[]',
      returns:
        block.opcode === 'procedures_definition_return' || mutation.returns === 'true' || mutation.returns === true,
    };
  }
  return null;
}

/** Add a synthetic top-level `procedures_call` that starts the entry point. */
function injectEntryCall(target: any, procedure: any, stamp: any) {
  const callId = `${stamp}_main`;
  target.blocks._blocks[callId] = {
    id: callId,
    opcode: 'procedures_call',
    next: null,
    parent: null,
    inputs: {},
    fields: {},
    shadow: false,
    topLevel: true,
    x: 0,
    y: 0,
    mutation: {
      tagName: 'mutation',
      children: [],
      proccode: procedure.proccode,
      argumentids: procedure.argumentids,
      warp: 'false',
      ...(procedure.returns ? { returns: 'true' } : {}),
    },
  };
  return callId;
}

/** Resolve files for a run, filtering them through the configured glob. */
function resolveRunFiles({
  fs,
  root,
  files,
  cwd,
  pattern,
}: {
  fs: ProjectFs;
  root: string;
  files?: string[];
  cwd: string;
  pattern: string;
}) {
  if (files?.length)
    return files.map((file: any) => {
      const absolute = resolvePath(cwd, file);
      return { file: absolute, relative: relativePath(root, absolute) };
    });
  return discoverRuns(fs, { dir: root, pattern });
}

/** Build the project plus the run entry files in memory. */
async function buildRunProject({ fs, root, loaded, runFiles, extensionResult, security }: any) {
  const runPaths = new Set(runFiles.map((entry: any) => entry.file));
  const projectSources = discoverSources(fs, root, {
    testPattern: loaded.fx?.tests ? loaded.fx.tests.pattern : DEFAULT_TEST_PATTERN,
    runPattern: loaded.fx?.run?.pattern,
  })
    .filter((file: any) => !runPaths.has(file))
    .map((file: any) => ({ file, source: fs.readText(file) }));

  const entries = runFiles.map((entry: any) => ({
    file: entry.file,
    source: fs.readText(entry.file),
  }));

  return buildFromVirtualFs({
    fs,
    loaded,
    options: {
      sources: [...projectSources, ...entries],
      runMode: true,
      security,
    },
    extensionResult,
  });
}

/**
 * Execute a run file's `main` function in a fresh headless VM.
 *
 * @param {object} options
 * @returns {Promise<object>}
 */
async function runInVm({
  root,
  runFiles,
  built,
  config,
  seed,
  onPrint = () => {},
  onOutput = () => {},
  onEvent = () => {},
  prompt = defaultPrompt,
  endpointClient = null,
  sourceMap = null,
}: any) {
  const started = performance.now();
  const startDate = new Date();
  const ask = (message: string) => prompt(message);
  const mode: RunMode = config.mode === 'service' ? 'service' : 'task';
  const serviceMode = mode === 'service';
  const lifetime = serviceMode && Number(config.lifetime) > 0 ? Number(config.lifetime) : 0;
  const idleTimeout = serviceMode && Number(config.idleTimeout) > 0 ? Number(config.idleTimeout) : 0;
  const client = endpointClient;
  let stopping = false;
  let stopReason: RunEndReason | null = null;
  let drained = false;
  let stopStepUsed = false;
  let requestStop: (reason: RunEndReason) => void = () => {};
  const nextTurn = () =>
    new Promise<void>((resolve) => {
      const setImmediateFn = (globalThis as any).setImmediate;
      if (typeof setImmediateFn === 'function') setImmediateFn(resolve);
      else setTimeout(resolve, 0);
    });
  const endpointCall = (op: string, args: unknown[]) => {
    if (!client) {
      const result = fail('unsupported', 'Endpoints are not available in this runtime');
      onEvent({
        event: 'endpoint-error',
        operation: op,
        code: 'unsupported',
        message: 'Endpoints are not available in this runtime',
      });
      return Promise.resolve(JSON.stringify(result));
    }
    return client.call(op, args).then((result: any) => JSON.stringify(result));
  };
  let vm;
  try {
    vm = await loadProject(built.sb3, {
      allowProjectExtensions: Boolean(config.allowProjectExtensions),
      trustedExtensionUrls: config.trustedExtensionUrls,
      allowedExtensionUrls: config.allowedExtensionUrls,
      extensionSandboxModes: config.extensionSandboxModes,
      security: config.security,
    });
  } catch (error: any) {
    throw new RunError(`could not load the project: ${error?.message ?? String(error)}`, { cause: error });
  }

  const runtime = vm.runtime;
  runtime.currentStepTime = 1000 / config.ticksPerSecond;
  runtime.updateCurrentMSecs = () => {};

  const prints: string[] = [];
  const errors: string[] = [];
  const errorSources: any[] = [];
  const warnings: string[] = [];
  const prompts: any[] = [];
  const currentSource = (): any => locateRuntimeError(sourceMap as SourceMap | null, runtime);
  const recordError = (message: string) => {
    errors.push(message);
    errorSources.push(currentSource());
  };
  const originalError = console.error;
  const originalWarn = console.warn;
  const originalRandom = Math.random;
  const compileErrorEvent = runtime.constructor?.COMPILE_ERROR ?? 'COMPILE_ERROR';
  const onCompileError = (_target: any, error: any) => {
    errors.push(error?.message ?? String(error));
    const blockId = error?.blockId ?? error?.block?.id ?? error?.block ?? error?.blockIdString;
    errorSources.push(blockId ? locateBlock(sourceMap as SourceMap | null, String(blockId)) : currentSource());
  };
  runtime.on?.(compileErrorEvent, onCompileError);

  console.error = (...args: any[]) => recordError(args.map(String).join(' '));
  console.warn = (...args: any[]) => warnings.push(args.map(String).join(' '));
  Math.random = mulberry32(seed);
  let explicitFailure: any = null;
  const emit = (type: any, text: any) => {
    const output = { type, text };
    onOutput(output);
    onEvent({ event: 'output', ...output });
  };

  installHostBlocks(runtime, {
    print(line) {
      prints.push(line);
      onPrint(line);
      emit('print', line);
    },
    warn(line) {
      warnings.push(line);
      emit('warn', line);
    },
    error(line) {
      const source = currentSource();
      errors.push(line);
      errorSources.push(source);
      explicitFailure ??= {
        name: 'RunError',
        message: `${line}${source ? ` (at ${formatSourceLocation(source)})` : ''}`,
        ...(source
          ? {
              source,
              file: source.file,
              line: source.line,
              column: source.column,
            }
          : {}),
      };
      emit('error', line);
    },
    assertFailed(line) {
      const source = currentSource();
      errors.push(line);
      errorSources.push(source);
      explicitFailure ??= {
        name: 'AssertionError',
        message: `${line}${source ? ` (at ${formatSourceLocation(source)})` : ''}`,
        ...(source
          ? {
              source,
              file: source.file,
              line: source.line,
              column: source.column,
            }
          : {}),
      };
      emit('error', line);
    },
    prompt(message) {
      emit('prompt', message);
      return ask(message) as any;
    },
    promptAsyncError: () =>
      new RunError('run.prompt needs a synchronous prompt in this runtime', {
        exitCode: RUN_EXIT.ERROR,
      }),
    onPrompt(message, answer) {
      prompts.push({ message, answer });
    },
    stop() {
      requestStop('stopped');
    },
    endpointCall,
  });
  requestStop = (reason: RunEndReason) => {
    if (stopping) return;
    stopping = true;
    stopReason = reason;
    if (!client) {
      drained = true;
      return;
    }
    Promise.resolve(client.stop()).then(
      () => {
        drained = true;
      },
      () => {
        drained = true;
      },
    );
  };

  const stage = runtime.getTargetForStage?.();
  const procedure = findMainProcedure(stage);
  let callId = null;
  let ticks = 0;
  let failure: any = null;
  let failureExit = RUN_EXIT.FAILED;
  let endReason: RunEndReason = 'completed';
  const hasRunnableThreads = () =>
    runtime.threads.some((thread: any) => {
      const status = thread?.status;
      return status !== 1 && status !== 4 && status !== 5;
    });
  const stepVm = () => {
    try {
      runtime.currentMSecs += 1000 / config.ticksPerSecond;
      runtime._step();
    } catch (error: any) {
      const source = currentSource();
      errors.push(error?.message ?? String(error));
      errorSources.push(source);
      if (config.failOnRuntimeError) {
        if (error && typeof error === 'object' && source) error.fxSource = source;
        throw error;
      }
    }
    ticks += 1;
  };
  const stopThreads = () => {
    try {
      vm.stopAll();
    } catch {
      // A VM that failed to load has nothing to stop.
    }
  };

  try {
    if (!procedure)
      throw new RunError('The project does not expose the run entry point `main`', { exitCode: RUN_EXIT.ERROR });
    if (typeof runtime._pushThread !== 'function')
      throw new RunError('This PenguinMod VM build cannot run project blocks by name', { exitCode: RUN_EXIT.ERROR });

    const stamp = `fxrun_${Date.now().toString(36)}`;
    callId = injectEntryCall(stage, procedure, stamp);
    const thread = runtime._pushThread(callId, stage);
    if (!thread) throw new RunError('Could not start the run entry point in the VM');

    // Start the task deadline and the service lifetime clock after the VM is
    // loaded, so project load time does not count against the run.
    const runStarted = performance.now();
    const deadline = runStarted + config.timeout;
    let idleSince: number | null = null;
    // Keep stepping until every script started by `main` has finished. A
    // broadcast or a cloned script may outlive the entry-point thread itself.
    // Service runs also stay alive while endpoint resources or writes remain.
    while (true) {
      const threadCount = runtime.threads.length;
      const openResources = client ? client.openResources : 0;
      if (stopping && drained) {
        // A pending endpoint call can finish while the session drains. Let the
        // script resume once after that call so statements after it can run,
        // then stop the remaining threads.
        if (!stopStepUsed && hasRunnableThreads()) {
          stopStepUsed = true;
          stepVm();
          if (explicitFailure) break;
          await nextTurn();
          continue;
        }
        if (threadCount > 0) stopThreads();
        break;
      }
      if (!serviceMode) {
        if (threadCount === 0) break;
        if (performance.now() > deadline) throw new RunTimeoutError(config.timeout);
      } else if (!stopping) {
        if (threadCount === 0 && openResources === 0) break;
        const now = performance.now();
        if (lifetime > 0 && now - runStarted >= lifetime) {
          requestStop('lifetime');
          continue;
        }
        const runnable = hasRunnableThreads();
        if (idleTimeout > 0) {
          const idleEligible = !runnable && (!client || client.activeWork === 0);
          if (idleEligible) {
            idleSince ??= now;
            if (now - idleSince >= idleTimeout) {
              requestStop('idle');
              continue;
            }
          } else {
            idleSince = null;
          }
        }
      }
      if (explicitFailure) break;
      const runnable = hasRunnableThreads();
      if (serviceMode && !runnable) {
        // Only promise waits (endpoint calls or extension promises) remain.
        // Do not spin or advance simulated ticks; wait for the next broker
        // message or timer, then let promise callbacks settle before stepping.
        if (client) await client.waitForActivity(25);
        else await nextTurn();
        await nextTurn();
        continue;
      }
      stepVm();
      if (explicitFailure) break;
      // Let promise-based extension and endpoint blocks settle between frames.
      await nextTurn();
    }

    if (explicitFailure) {
      failure = explicitFailure;
      failureExit = RUN_EXIT.FAILED;
      endReason = 'error';
    } else if (config.failOnRuntimeError && errors.length > 0) {
      const source = errorSources.find(Boolean) ?? explicitFailure?.source ?? null;
      const error: any = new Error(
        `runtime error: ${errors[0]}${source ? ` (at ${formatSourceLocation(source)})` : ''}`,
      );
      error.fxSource = source;
      throw error;
    } else if (stopReason) endReason = stopReason;
  } catch (error: any) {
    const source = error?.fxSource ?? explicitFailure?.source ?? errorSources.find(Boolean) ?? null;
    failure = {
      name: error?.name ?? 'Error',
      message: error?.message ?? String(error),
      ...(source
        ? {
            source,
            file: source.file,
            line: source.line,
            column: source.column,
          }
        : {}),
    };
    failureExit = error?.exitCode ?? RUN_EXIT.FAILED;
    endReason = error?.name === 'TimeoutError' ? 'timeout' : 'error';
  } finally {
    runtime.off?.(compileErrorEvent, onCompileError);
    console.error = originalError;
    console.warn = originalWarn;
    Math.random = originalRandom;
    if (callId && stage?.blocks?._blocks) delete stage.blocks._blocks[callId];
    try {
      vm.stopAll();
    } catch {
      // A VM that failed to load has nothing to stop.
    }
  }

  return {
    dir: root,
    version: productVersion(),
    startTime: startDate.toISOString(),
    durationMs: Math.round(performance.now() - started),
    seed,
    ticks,
    mode,
    endReason,
    files: runFiles.map((entry: any) => ({
      file: entry.relative,
      entry: 'main',
      status: failure ? 'failed' : 'passed',
      error: failure,
    })),
    prints,
    output: prints,
    errors,
    warnings,
    prompts,
    error: failure,
    ok: !failure,
    exitCode: failure ? failureExit : RUN_EXIT.OK,
  };
}

let runQueue: Promise<any> = Promise.resolve();

/**
 * Run a project's entry point headlessly.
 *
 * @param {object} [options]
 * @param {string} [options.dir] project directory
 * @param {string[]} [options.files] explicit run files, relative to `cwd`
 * @param {string} [options.cwd] base for explicit files
 * @param {object} [options.loaded] preloaded project config
 * @param {Record<string, object>} [options.catalog]
 * @param {Record<string, string>} [options.extensionUrls]
 * @param {number} [options.seed]
 * @param {number} [options.timeout]
 * @param {number} [options.ticksPerSecond]
 * @param {boolean} [options.failOnRuntimeError]
 * @param {boolean} [options.allowProjectExtensions] trust this project's extensions
 * @param {boolean} [options.allowExternalIO] allow network access during the run
 * @param {(line: string) => void} [options.onPrint]
 * @param {(output: {type: "print"|"warn"|"error"|"prompt", text: string}) => void} [options.onOutput]
 * @param {(message: string) => string} [options.prompt] read a line for `run.prompt`
 * @returns {Promise<object>}
 */
export function runRuns(options: any = {}) {
  // Runs swap process-wide state (stdin, console, Math.random and the
  // external-I/O guard), so overlapping API calls must not interleave.
  const result = runQueue.then(() => runRunsNow(options));
  runQueue = result.catch(() => {});
  return result as Promise<any>;
}

async function runRunsNow({
  fs,
  dir = '/',
  files,
  cwd = '/',
  loaded: provided,
  extensionState,
  security,
  seed,
  timeout,
  ticksPerSecond,
  failOnRuntimeError,
  allowProjectExtensions = false,
  allowExternalIO = false,
  onPrint = () => {},
  onOutput = () => {},
  onEvent = () => {},
  prompt = defaultPrompt,
  endpoint,
  mode = 'task',
  lifetime,
  idleTimeout,
  drainTimeout,
}: any = {}) {
  if (!fs) throw new RunError('runRuns needs a project filesystem');
  const root = resolvePath('/', dir);
  const loaded = provided ?? loadConfigFrom(fs, root);
  const configDir = loaded.path ? dirname(loaded.path) : root;
  const settings = loaded.fx?.run || { ...DEFAULT_RUN };

  const config = {
    ...DEFAULT_RUN,
    ...settings,
    seed: seed ?? settings.seed ?? DEFAULT_RUN.seed,
    timeout: timeout ?? settings.timeout ?? DEFAULT_RUN.timeout,
    ticksPerSecond: ticksPerSecond ?? settings.ticksPerSecond ?? DEFAULT_RUN.ticksPerSecond,
    failOnRuntimeError: failOnRuntimeError ?? settings.failOnRuntimeError ?? DEFAULT_RUN.failOnRuntimeError,
    allowProjectExtensions: Boolean(allowProjectExtensions),
    allowExternalIO: Boolean(allowExternalIO),
    security: security ?? loaded.fx?.security,
    mode: mode === 'service' ? 'service' : 'task',
    lifetime: Number(lifetime ?? 0),
    idleTimeout: Number(idleTimeout ?? 0),
    drainTimeout: drainTimeout === undefined ? 5000 : Math.max(0, Number(drainTimeout)),
  };

  const promptHandler = normalizePromptInput(prompt);
  const discovered = resolveRunFiles({
    fs,
    root,
    files,
    cwd,
    pattern: settings.pattern,
  });
  if (discovered.length === 0)
    throw new RunError(`No run files matched ${JSON.stringify(settings.pattern)} under ${root}`, {
      exitCode: RUN_EXIT.ERROR,
    });

  let parsedRuns;
  try {
    parsedRuns = parseRuns(
      discovered.map((entry: any) => ({
        file: entry.relative,
        source: fs.readText(entry.file),
      })),
    );
  } catch (error: any) {
    throw new RunError(error.message, {
      cause: error,
      file: error.file ?? null,
      line: error.line ?? null,
      column: error.column ?? null,
    });
  }
  const runFiles = parsedRuns.map((parsed: any, index: any) => ({
    ...parsed,
    absolute: discovered[index].file,
    relative: discovered[index].relative,
  }));

  let extensions: any = extensionState;
  if (!extensions)
    extensions = await loadProjectCatalog({
      fs,
      configDir,
      loaded,
      security: config.security,
      trustedExtensions: [],
    });

  config.allowedExtensionUrls = Object.values(extensions.extensionUrls ?? {});
  config.extensionSandboxModes = Object.fromEntries(
    (extensions.extensions ?? [])
      .map((entry: any) => [extensions.extensionUrls?.[entry.id] ?? entry.dataUri ?? entry.url, entry.sandboxMode])
      .filter((entry: any) => entry[0]),
  );
  config.trustedExtensionUrls = (extensions.extensions ?? [])
    .filter((entry: any) => entry.sandboxMode === 'unsandboxed' || entry.trusted)
    .map((entry: any) => extensions.extensionUrls?.[entry.id] ?? entry.dataUri ?? entry.url)
    .filter(Boolean);

  let built;
  try {
    built = await buildRunProject({
      fs,
      root,
      loaded,
      runFiles: runFiles.map((entry: any) => ({
        file: entry.absolute,
        relative: entry.relative,
      })),
      extensionResult: extensions,
      security: config.security,
    });
  } catch (error: any) {
    throw new RunError(error.message, {
      cause: error,
      file: error.file ?? null,
      line: error.line ?? null,
      column: error.column ?? null,
    });
  }

  const restoreExternalIO = config.allowExternalIO
    ? () => {}
    : installExternalIOGuard(Object.values(extensions.extensionUrls ?? {}), {
        label: 'this run',
      });
  onEvent({ event: 'run-start', dir: root, seed: config.seed });
  try {
    const result = await runInVm({
      root,
      runFiles: runFiles.map((entry: any) => ({
        file: entry.absolute,
        relative: entry.relative,
      })),
      built,
      config,
      seed: config.seed,
      onPrint,
      onOutput,
      onEvent,
      prompt: promptHandler ?? (() => ''),
      endpointClient: endpoint?.client ?? null,
      sourceMap: built?.sourceMap ?? null,
    });
    result.warnings.unshift(...extensions.warnings);
    onEvent({ event: 'run-end', result });
    return result;
  } finally {
    restoreExternalIO();
  }
}
