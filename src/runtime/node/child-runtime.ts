/**
 * Node execution child process.
 *
 * The parent sends one execution request over IPC. The child owns the VM and
 * runs tests or a project. It never inherits host environment variables.
 */
import fs from 'node:fs';
import process from 'node:process';
import { decodeBase64 } from '../../base64.js';
import { createProjectFileSet } from '../../project-files.js';
import { setProduct } from '../../product.js';
import { runTests } from '../../test/runner.js';
import { runRuns } from '../../run/runner.js';
import { EndpointClient } from '../../run/endpoints/client.js';
import { setProjectLoader } from '../types.js';
import { loadProject, setVmBundlePath, setVmBundleSource } from './vm.js';

const PROMPT_PREFIX = '\u001eFX_PROMPT ';
let endpointClient: EndpointClient | null = null;
let started = false;

function send(message: any): void {
  process.send?.(message);
}

function promptSync(message: string): string {
  fs.writeSync(1, `${PROMPT_PREFIX}${JSON.stringify({ message })}\n`);
  const bytes: number[] = [];
  const buf = Buffer.alloc(1);
  for (;;) {
    let count: number;
    try {
      count = fs.readSync(0, buf, 0, 1, null);
    } catch (error: any) {
      if (error?.code === 'EAGAIN') continue;
      throw error;
    }
    if (count === 0) break;
    if (buf[0] === 10) break;
    bytes.push(buf[0] as number);
  }
  return Buffer.from(bytes).toString('utf8').replace(/\r$/, '');
}

function applyRuntimeRequest(request: any): void {
  if (request.product != null) setProduct(request.product);
  if (request.vmBundle != null) {
    if (typeof request.vmBundle === 'string') setVmBundleSource(request.vmBundle);
    else if (typeof request.vmBundle?.bytes === 'string') setVmBundleSource(decodeBase64(request.vmBundle.bytes));
  }
  if (request.vmBundlePath != null) setVmBundlePath(String(request.vmBundlePath));
}

async function execute(request: any): Promise<void> {
  applyRuntimeRequest(request);
  const files = (request.files ?? []).map((file: any) => ({
    path: file.path,
    bytes: decodeBase64(file.bytes),
  }));
  const { fs: projectFs } = createProjectFileSet(files);
  const onEvent = (event: any) => send({ type: 'event', event });
  if (request.mode === 'run') {
    if (request.endpoint) {
      endpointClient = new EndpointClient({
        sessionId: String(request.endpoint.sessionId),
        policy: request.endpoint.policy,
        transport: (message) => send(message),
      });
    }
    const result = await runRuns({
      ...(request.options ?? {}),
      fs: projectFs,
      loaded: request.loaded,
      extensionState: request.extensionState,
      prompt: promptSync,
      onEvent,
      endpoint: endpointClient ? { client: endpointClient } : undefined,
    });
    endpointClient?.close();
    send({ type: 'result', result });
  } else {
    if (request.endpoint) {
      endpointClient = new EndpointClient({
        sessionId: String(request.endpoint.sessionId),
        policy: request.endpoint.policy,
        transport: (message) => send(message),
      });
    }
    const result = await runTests({
      ...(request.options ?? {}),
      fs: projectFs,
      loaded: request.loaded,
      extensionState: request.extensionState,
      prompt: promptSync,
      onEvent,
      endpoint: endpointClient ? { client: endpointClient } : undefined,
    });
    endpointClient?.close();
    endpointClient = null;
    send({ type: 'result', result });
  }
}

/** Start the IPC listener in a child process or in the current SEA process. */
export function runExecutionChild(): void {
  if (started) return;
  started = true;
  setProjectLoader((sb3, options) => loadProject(sb3, options));

  process.on('message', (message: any) => {
    if (!message) return;
    if (message.type === 'endpoint') {
      endpointClient?.handleMessage(message);
      return;
    }
    if (message.type !== 'execute') return;
    execute(message)
      .catch((error: any) => {
        send({
          type: 'error',
          error: {
            name: error?.name ?? 'Error',
            message: error?.message ?? String(error),
            exitCode: error?.exitCode ?? error?.code,
            stack: error?.stack,
          },
        });
      })
      .finally(() => {
        // Give IPC a turn to flush before exiting.
        setImmediate(() => process.exit(0));
      });
  });

  process.on('disconnect', () => process.exit(0));
}
