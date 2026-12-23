/**
 * Browser runtime for `test()` and `run()`.
 *
 * Config and extensions are resolved on the calling thread. The project runs
 * in a worker. The worker loads the bundled browser VM lazily.
 *
 * Run endpoints are brokered on this page. The worker gets a dedicated
 * MessagePort endpoint client; a host adapter stays on the page.
 */
import { encodeBase64Bytes } from '../../base64.js';
import { projectRelativePath } from '../../project-files.js';
import { prepareExecution } from '../../project-api.js';
import { loadProduct } from '../../product.js';
import { testFailureReport, runFailureResult } from '../report.js';
import type { FileSet } from '../../project-files.js';
import type { PromptInput, TestSelectionInput } from '../options.js';
import { normalizePromptInput } from '../../prompt.js';
import { EndpointBroker } from '../../run/endpoints/broker.js';
import { normalizeEndpointPolicy } from '../../run/endpoints/grants.js';
import { WEB_WORKER_PROTOCOL } from './protocol.js';
import type {
  EndpointGrants,
  EndpointHostAdapter,
  EndpointLimits,
  EndpointPolicy,
  RunMode,
} from '../../run/endpoints/types.js';

export interface WebExecutionOptions {
  filter?: string;
  /** Exact test names (or file/name pairs). Takes precedence over `filter`. */
  testSelection?: TestSelectionInput[];
  entry?: string;
  files?: string[];
  timeout?: number;
  hardTimeout?: number;
  seed?: number;
  ticksPerSecond?: number;
  failOnRuntimeError?: boolean;
  slow?: boolean;
  allowExternalIO?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: any) => void;
  prompt?: PromptInput;
  fetch?: typeof fetch;
  fetchImpl?: typeof fetch;
  security?: {
    network?: boolean;
    filesystem?: boolean;
    extensions?: 'sandboxed' | 'unsandboxed';
  };
  trustedExtensions?: string[];
  projectConfig?: Record<string, any>;
  fxConfig?: Record<string, any>;
  useConfigFile?: boolean;
  testPattern?: string | null;
  runPattern?: string | null;
  mode?: RunMode;
  lifetime?: number;
  idleTimeout?: number;
  drainTimeout?: number;
  endpointGrants?: EndpointGrants;
  endpointLimits?: Partial<EndpointLimits>;
  endpointHost?: EndpointHostAdapter;
  /** Worker script URL. Ignored when `createWorker` is set. */
  workerUrl?: string | URL;
  /**
   * Create the execution worker directly. Takes precedence over `workerUrl`.
   * The runtime takes ownership and terminates the worker when the call ends, so return a new worker for each call.
   */
  createWorker?: () => Worker;
  /** URL of the PenguinMod VM bundle loaded inside the worker. */
  vmBundleUrl?: string | URL;
}

function serializableOptions(options: WebExecutionOptions): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of [
    'filter',
    'testSelection',
    'entry',
    'files',
    'timeout',
    'seed',
    'ticksPerSecond',
    'failOnRuntimeError',
    'slow',
    'allowExternalIO',
    'security',
    'mode',
    'lifetime',
    'idleTimeout',
    'drainTimeout',
  ] as const) {
    const value = (options as any)[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function defaultWorkerUrl(): URL {
  // Keep import.meta.url in a variable so the bundler leaves this runtime URL
  // alone instead of copying a source asset at build time.
  const base = import.meta.url;
  return new URL('./worker.js', base);
}

const claimedWorkers = new WeakSet<Worker>();
const HANDSHAKE_TIMEOUT_MS = 5000;

function claimWorker(worker: Worker): Worker {
  if (claimedWorkers.has(worker))
    throw new Error(
      'The execution worker is already in use. createWorker must return a new Worker for each call because the runtime terminates it.',
    );
  claimedWorkers.add(worker);
  return worker;
}

export async function execute(mode: 'test' | 'run', files: FileSet, options: WebExecutionOptions = {}): Promise<any> {
  let prepared: Awaited<ReturnType<typeof prepareExecution>>;
  try {
    prepared = await prepareExecution(files, options);
  } catch (error: any) {
    const message = error?.message ?? String(error);
    options.onEvent?.({ event: 'diagnostic', file: null, message });
    const report = mode === 'run' ? runFailureResult(message, error?.name ?? 'RunError') : testFailureReport(message);
    options.onEvent?.({ event: 'run-end', result: report });
    return report;
  }

  const runMode = mode === 'run';
  const endpointRequested =
    runMode || options.endpointHost != null || options.endpointGrants != null || options.endpointLimits != null;
  let endpointPolicy: EndpointPolicy | null = null;
  if (endpointRequested) {
    try {
      endpointPolicy = normalizeEndpointPolicy({
        grants: options.endpointGrants,
        limits: options.endpointLimits,
      });
    } catch (error: any) {
      const message = error?.message ?? String(error);
      options.onEvent?.({ event: 'diagnostic', file: null, message });
      const report = mode === 'run' ? runFailureResult(message, error?.name ?? 'RunError') : testFailureReport(message);
      options.onEvent?.({ event: 'run-end', result: report });
      return report;
    }
  }
  const promptHandler = normalizePromptInput(options.prompt);

  const serializedFiles = prepared.fs.listFiles('/').map((file) => ({
    path: projectRelativePath(file),
    bytes: encodeBase64Bytes(prepared.fs.readBytes(file)),
  }));
  const worker = options.createWorker
    ? claimWorker(options.createWorker())
    : new Worker(options.workerUrl ?? defaultWorkerUrl(), { type: 'module' });
  const id = `fx-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const exactSelectionRequested = Array.isArray(options.testSelection) && options.testSelection.length > 0;
  const vmBundleRequested = options.vmBundleUrl != null;
  const handshakeRequested = exactSelectionRequested || vmBundleRequested;

  const sessionId = `fx-endpoint-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let broker: EndpointBroker | null = null;
  let port1: MessagePort | null = null;
  let port2: MessagePort | null = null;
  if (endpointPolicy) {
    const channel = new MessageChannel();
    port1 = channel.port1;
    port2 = channel.port2;
    broker = new EndpointBroker({
      sessionId,
      policy: endpointPolicy,
      adapter: options.endpointHost ?? null,
      projectFs: prepared.fs,
      onEvent: options.onEvent,
      send: (message) => {
        try {
          port1?.postMessage(message);
        } catch {
          // The worker may already be gone.
        }
      },
      drainTimeout: options.drainTimeout ?? 5000,
    });
    port1.onmessage = (event: MessageEvent) => broker?.handleMessage(event.data);
    port1.start?.();
  }

  let settled = false;
  let rejectCurrent: ((error: any) => void) | null = null;
  let hardTimeout: number | undefined = options.hardTimeout;
  if (hardTimeout == null) {
    if (runMode && options.mode === 'service') {
      const lifetime = Number(options.lifetime ?? 0);
      if (lifetime > 0) {
        const drain = Math.max(0, Number(options.drainTimeout ?? 5000));
        hardTimeout = lifetime + drain + 15000;
      }
    } else {
      hardTimeout = Math.max(Number(options.timeout ?? 0) > 0 ? Number(options.timeout) + 15000 : 30000, 30000);
    }
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  if (hardTimeout != null) {
    timer = setTimeout(() => {
      fail(new Error(`Project ${mode} timed out after ${hardTimeout}ms`));
    }, hardTimeout);
  }
  const closeBroker = () => (broker ? broker.close() : Promise.resolve(null));
  const stopAll = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (handshakeTimer) clearTimeout(handshakeTimer);
    handshakeTimer = null;
    options.signal?.removeEventListener('abort', abort);
    if (port1) {
      port1.onmessage = null;
      try {
        port1.close();
      } catch {
        // Already closed.
      }
    }
    try {
      port2?.close();
    } catch {
      // Already transferred or closed.
    }
    try {
      worker.terminate();
    } catch {
      // Already stopped.
    }
  };
  const abort = () => {
    const error: any = new Error('Project execution was cancelled');
    error.name = 'AbortError';
    fail(error);
  };
  function fail(error: any) {
    if (settled) return;
    settled = true;
    stopAll();
    closeBroker().then(
      () => rejectCurrent?.(error),
      () => rejectCurrent?.(error),
    );
  }
  return new Promise((resolve, reject) => {
    rejectCurrent = reject;
    if (options.signal?.aborted) {
      abort();
      return;
    }
    options.signal?.addEventListener('abort', abort, { once: true });
    let executeSent = false;
    const submitExecute = () => {
      if (executeSent) return;
      executeSent = true;
      worker.postMessage(
        {
          type: 'fx-execute',
          id,
          protocol: WEB_WORKER_PROTOCOL,
          mode,
          files: serializedFiles,
          loaded: prepared.loaded,
          extensionState: prepared.extensionState,
          options: serializableOptions(options),
          ...(options.vmBundleUrl != null ? { vmBundleUrl: String(options.vmBundleUrl) } : {}),
          product: loadProduct(),
          ...(endpointPolicy ? { endpoint: { sessionId, policy: endpointPolicy } } : {}),
          ...(port2 ? { port: port2 } : {}),
        },
        port2 ? [port2] : [],
      );
    };
    worker.addEventListener('message', (event: MessageEvent) => {
      const message = event.data;
      if (!message || message.id !== id) return;
      if (message.type === 'fx-ready') {
        if (settled || executeSent) return;
        if (handshakeTimer) clearTimeout(handshakeTimer);
        handshakeTimer = null;
        if (message.protocol !== WEB_WORKER_PROTOCOL) {
          fail(
            new Error(
              `This execution worker uses protocol ${message.protocol ?? 'none'}; this runtime needs protocol ${WEB_WORKER_PROTOCOL}`,
            ),
          );
          return;
        }
        if (exactSelectionRequested && message.features?.exactTestSelection !== true) {
          fail(new Error('This execution worker does not support exact test selection; update the worker script'));
          return;
        }
        if (vmBundleRequested && message.features?.vmBundleUrl !== true) {
          fail(new Error('This execution worker does not support vmBundleUrl; update the worker script'));
          return;
        }
        submitExecute();
        return;
      }
      if (message.type === 'fx-event') {
        options.onEvent?.(message.event);
      } else if (message.type === 'fx-result') {
        if (settled) return;
        settled = true;
        stopAll();
        void closeBroker().then(
          (summary) => {
            const result = message.result;
            if (result && summary) result.endpoint = summary;
            resolve(result);
          },
          () => resolve(message.result),
        );
      } else if (message.type === 'fx-error') {
        const error: any = new Error(message.error?.message ?? 'Execution failed');
        error.name = message.error?.name ?? 'Error';
        if (message.error?.exitCode != null) error.exitCode = message.error.exitCode;
        fail(error);
      } else if (message.type === 'fx-prompt') {
        const sab = message.sab;
        const reply = (status: number, text: string) => {
          if (!(sab instanceof SharedArrayBuffer)) return;
          const bytes = new TextEncoder().encode(String(text)).slice(0, 8184);
          const state = new Int32Array(sab, 0, 2);
          new Uint8Array(sab, 8).set(bytes);
          Atomics.store(state, 1, bytes.length);
          Atomics.store(state, 0, status);
          Atomics.notify(state, 0, 1);
        };
        if (!promptHandler) {
          if (mode === 'test') {
            reply(1, '');
            return;
          }
          if (settled) return;
          settled = true;
          stopAll();
          void closeBroker().finally(() =>
            reject(new Error('This project asks for input with run.prompt, but no prompt callback was provided')),
          );
          return;
        }
        void Promise.resolve(promptHandler(String(message.message ?? ''))).then(
          (answer) => reply(1, String(answer ?? '')),
          (error) => {
            if (sab instanceof SharedArrayBuffer) {
              reply(2, error?.message ?? String(error));
              return;
            }
            fail(error);
          },
        );
      }
    });
    worker.addEventListener('error', (event) => {
      if (settled) return;
      settled = true;
      stopAll();
      const error = event instanceof Error ? event : new Error(String((event as any).message ?? event));
      void closeBroker().finally(() => reject(error));
    });
    if (handshakeRequested) {
      handshakeTimer = setTimeout(() => {
        handshakeTimer = null;
        fail(
          new Error(
            'The execution worker did not answer the protocol handshake; the worker script is too old or does not support this runtime',
          ),
        );
      }, HANDSHAKE_TIMEOUT_MS);
      worker.postMessage({ type: 'fx-hello', id, protocol: WEB_WORKER_PROTOCOL });
    } else {
      submitExecute();
    }
  });
}

export function testProject(files: FileSet, options: WebExecutionOptions = {}) {
  return execute('test', files, options);
}

export function runProject(files: FileSet, options: WebExecutionOptions = {}) {
  return execute('run', files, options);
}
