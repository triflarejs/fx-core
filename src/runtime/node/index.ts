/**
 * Node runtime for `test()` and `run()`.
 *
 * Config and extensions are resolved in the host process (where fetch and
 * trust options live). Project execution runs in a child process with no
 * inherited environment and with Node permission flags for filesystem and
 * network access.
 *
 * Run endpoints are brokered in this host process. The child gets an IPC
 * endpoint client; it never gets sockets or host files.
 */
import { randomUUID } from 'node:crypto';
import { fork, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeBase64Bytes } from '../../base64.js';
import { projectRelativePath } from '../../project-files.js';
import { prepareExecution } from '../../project-api.js';
import { loadProduct } from '../../product.js';
import { testFailureReport, runFailureResult } from '../report.js';
import type { FileSet } from '../../project-files.js';
import type { ExecutionOptions, NodeChildProcessOptions } from '../options.js';
import { normalizePromptInput } from '../../prompt.js';
import { EndpointBroker } from '../../run/endpoints/broker.js';
import { normalizeEndpointPolicy } from '../../run/endpoints/grants.js';
import type { EndpointPolicy } from '../../run/endpoints/types.js';
import { createNodeEndpointHost } from './endpoints.js';

export { createNodeEndpointHost };
export { runExecutionChild } from './child-runtime.js';
export { setVmBundlePath, setVmBundleSource } from './vm.js';
export { createFileCompileCache, FileCompileCache } from './cache.js';
export type { FileCompileCacheOptions } from './cache.js';
export type { NodeEndpointHostOptions } from './endpoints.js';
export type { ExecutionOptions, NodeChildProcessOptions } from '../options.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CHILD_ENTRY = path.join(here, 'child.js');
const PACKAGE_ROOT = path.resolve(here, '../../..');

export type ExecutionMode = 'test' | 'run';

function serializableOptions(options: ExecutionOptions): Record<string, any> {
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

function permissionFlags(
  security: { network?: boolean; filesystem?: boolean },
  childOptions?: NodeChildProcessOptions,
): string[] {
  const readPaths = childOptions?.fsRead ?? [PACKAGE_ROOT];
  const flags = ['--permission', ...readPaths.map((entry) => `--allow-fs-read=${entry}`)];
  if (security.network) flags.push('--allow-net');
  if (security.filesystem) flags.push('--allow-fs-read=*');
  return flags;
}

function startChildProcess(security: { network?: boolean; filesystem?: boolean }, options?: NodeChildProcessOptions) {
  const env = { ...(options?.env ?? {}) };
  const flags = permissionFlags(security, options);
  if (options?.spawn) {
    return spawn(options.execPath ?? process.execPath, [...flags, ...(options.args ?? [])], {
      env,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
  }
  const entry = options?.entry ?? CHILD_ENTRY;
  const forkOptions: Parameters<typeof fork>[2] = {
    env,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    execArgv: flags,
  };
  if (options?.execPath !== undefined) forkOptions.execPath = options.execPath;
  return fork(entry, options?.args ?? [], forkOptions);
}

export async function execute(mode: ExecutionMode, files: FileSet, options: ExecutionOptions = {}): Promise<any> {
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

  const serializedFiles = prepared.fs.listFiles('/').map((file) => ({
    path: projectRelativePath(file),
    bytes: encodeBase64Bytes(prepared.fs.readBytes(file)),
  }));
  const security = {
    network: Boolean(prepared.loaded.security?.network),
    filesystem: Boolean(prepared.loaded.security?.filesystem),
  };
  const child = startChildProcess(security, options.child);

  const sessionId = randomUUID();
  let broker: EndpointBroker | null = null;
  if (endpointPolicy) {
    const adapter = options.endpointHost ?? (runMode ? createNodeEndpointHost() : null);
    broker = new EndpointBroker({
      sessionId,
      policy: endpointPolicy,
      adapter,
      projectFs: prepared.fs,
      onEvent: options.onEvent,
      send: (message) => {
        try {
          child.send(message);
        } catch {
          // The child may already be gone.
        }
      },
      drainTimeout: options.drainTimeout ?? 5000,
    });
  }

  let settled = false;
  let stderr = '';
  let stdoutBuffer = '';
  let promptChain: Promise<void> = Promise.resolve();
  const promptHandler = normalizePromptInput(options.prompt);
  let hardTimer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: () => void;

  const stopChild = () => {
    if (hardTimer) clearTimeout(hardTimer);
    hardTimer = null;
    options.signal?.removeEventListener('abort', onAbort);
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  };

  const closeBroker = () => (broker ? broker.close() : Promise.resolve(null));

  const fail = (reject: (error: any) => void, error: any) => {
    if (settled) return;
    settled = true;
    stopChild();
    closeBroker().then(
      () => reject(error),
      () => reject(error),
    );
  };

  return new Promise((resolve, reject) => {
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
    if (hardTimeout != null) {
      hardTimer = setTimeout(() => {
        fail(reject, new Error(`Project ${mode} timed out after ${hardTimeout}ms`));
      }, hardTimeout);
    }

    onAbort = () => {
      const error: any = new Error('Project execution was cancelled');
      error.name = 'AbortError';
      fail(reject, error);
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    // Prompt requests come on stdout because the child blocks synchronously
    // while the host awaits an async prompt callback.
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf('\n');
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        newline = stdoutBuffer.indexOf('\n');
        if (!line.startsWith('\u001eFX_PROMPT ')) continue;
        const request = JSON.parse(line.slice('\u001eFX_PROMPT '.length));
        promptChain = promptChain.then(async () => {
          if (settled) return;
          if (!promptHandler) {
            if (mode === 'test') {
              if (!settled) child.stdin?.write('\n');
              return;
            }
            fail(reject, new Error('This project asks for input with run.prompt, but no prompt callback was provided'));
            return;
          }
          try {
            const answer = String((await promptHandler(String(request.message ?? ''))) ?? '');
            if (!settled) child.stdin?.write(`${answer}\n`);
          } catch (error: any) {
            fail(reject, error);
          }
        });
      }
    });

    child.on('message', (message: any) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'endpoint') {
        broker?.handleMessage(message);
        return;
      }
      if (message.type === 'event') {
        options.onEvent?.(message.event);
      } else if (message.type === 'result') {
        if (settled) return;
        settled = true;
        stopChild();
        void closeBroker().then(
          (summary) => {
            const result = message.result;
            if (result && summary) result.endpoint = summary;
            resolve(result);
          },
          () => resolve(message.result),
        );
      } else if (message.type === 'error') {
        if (settled) return;
        settled = true;
        stopChild();
        const name = message.error?.name ?? 'Error';
        const detail = message.error?.message ?? 'Project execution failed';
        const exitCode = message.error?.exitCode ?? 2;
        const report = mode === 'run' ? runFailureResult(detail, name) : testFailureReport(detail);
        report.exitCode = exitCode;
        void closeBroker().then(
          (summary) => {
            if (summary) report.endpoint = summary;
            options.onEvent?.({ event: 'run-end', result: report });
            resolve(report);
          },
          () => {
            options.onEvent?.({ event: 'run-end', result: report });
            resolve(report);
          },
        );
      }
    });

    child.on('error', (error) => fail(reject, error));
    child.on('exit', (code, signal) => {
      if (settled) return;
      const detail = stderr.trim();
      const error: any = new Error(
        `The project process exited before returning a result (${signal ?? code})${detail ? `: ${detail}` : ''}`,
      );
      error.code = code;
      fail(reject, error);
    });

    let vmBundle: unknown;
    if (typeof options.vmBundle === 'string') vmBundle = options.vmBundle;
    else if (options.vmBundle !== undefined) vmBundle = { bytes: encodeBase64Bytes(options.vmBundle) };
    child.send({
      type: 'execute',
      mode,
      files: serializedFiles,
      loaded: prepared.loaded,
      extensionState: prepared.extensionState,
      options: serializableOptions(options),
      product: loadProduct(),
      ...(vmBundle !== undefined ? { vmBundle } : {}),
      ...(options.vmBundlePath !== undefined ? { vmBundlePath: options.vmBundlePath } : {}),
      ...(endpointPolicy ? { endpoint: { sessionId, policy: endpointPolicy } } : {}),
    });
  });
}

export function testProject(files: FileSet, options: ExecutionOptions = {}) {
  return execute('test', files, options);
}

export function runProject(files: FileSet, options: ExecutionOptions = {}) {
  return execute('run', files, options);
}
