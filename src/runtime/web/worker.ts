/**
 * Browser VM worker entry. Runs tests or a project inside a dedicated Worker.
 */
import { decodeBase64 } from '../../base64.js';
import { createProjectFileSet } from '../../project-files.js';
import { setProduct } from '../../product.js';
import { runTests } from '../../test/runner.js';
import { runRuns } from '../../run/runner.js';
import { EndpointClient } from '../../run/endpoints/client.js';
import { installVendoredVm } from '../../vm.js';
import { setProjectLoader } from '../types.js';
import { loadProjectInVm } from '../../vm.js';
import { WEB_WORKER_FEATURES, WEB_WORKER_PROTOCOL } from './protocol.js';

const scope: any = globalThis as any;

async function install(): Promise<void> {
  await installVendoredVm();
  setProjectLoader((sb3, options) => loadProjectInVm(sb3, options));
}

let ready: Promise<void> | null = null;

scope.addEventListener('message', (event: MessageEvent) => {
  const request = event.data;
  if (!request) return;
  if (request.type === 'fx-hello') {
    if (request.protocol !== WEB_WORKER_PROTOCOL) {
      scope.postMessage({
        type: 'fx-error',
        id: request.id,
        error: {
          name: 'Error',
          message: `Unsupported worker protocol ${request.protocol ?? 'none'}; this worker supports ${WEB_WORKER_PROTOCOL}`,
        },
      });
      return;
    }
    scope.postMessage({
      type: 'fx-ready',
      id: request.id,
      protocol: WEB_WORKER_PROTOCOL,
      features: WEB_WORKER_FEATURES,
    });
    return;
  }
  if (request.type !== 'fx-execute') return;
  void handle(request);
});

async function handle(request: any): Promise<void> {
  const { id, mode, files } = request;
  const post = (message: any) => scope.postMessage({ ...message, id });
  try {
    const options = request.options ?? {};
    const exactSelectionRequested = Array.isArray(options.testSelection) && options.testSelection.length > 0;
    const vmBundleRequested = request.vmBundleUrl != null;
    if (request.protocol != null && request.protocol !== WEB_WORKER_PROTOCOL) {
      throw new Error(`Unsupported worker protocol ${request.protocol}; this worker supports ${WEB_WORKER_PROTOCOL}`);
    }
    if (request.protocol !== WEB_WORKER_PROTOCOL) {
      if (exactSelectionRequested)
        throw new Error('Exact test selection needs a newer worker protocol; update the worker script');
      if (vmBundleRequested)
        throw new Error('vmBundleUrl needs a newer worker protocol; update the worker script');
    }
    if (request.product != null) setProduct(request.product);
    if (request.vmBundleUrl != null) {
      await installVendoredVm({ url: request.vmBundleUrl });
    } else {
      ready ??= install();
      await ready;
    }
    const { fs: projectFs } = createProjectFileSet(
      (files ?? []).map((file: any) => ({
        path: file.path,
        bytes: decodeBase64(file.bytes),
      })),
    );
    const onEvent = (event: any) => post({ type: 'fx-event', event });
    let endpointClient: EndpointClient | null = null;
    const port: MessagePort | null = request.port ?? null;
    if (request.endpoint && port) {
      endpointClient = new EndpointClient({
        sessionId: String(request.endpoint.sessionId),
        policy: request.endpoint.policy,
        transport: (message) => port.postMessage(message),
      });
      port.onmessage = (event: MessageEvent) => endpointClient?.handleMessage(event.data);
      port.start?.();
    }
    const promptFromHost = (message: string) => {
      if (typeof SharedArrayBuffer !== 'function') {
        if (mode === 'run') {
          post({ type: 'fx-prompt', message });
          throw new Error('run.prompt needs SharedArrayBuffer support in this browser worker');
        }
        return '';
      }
      const sab = new SharedArrayBuffer(8192);
      const state = new Int32Array(sab, 0, 2);
      post({ type: 'fx-prompt', message, sab });
      Atomics.wait(state, 0, 0);
      const status = Atomics.load(state, 0);
      const length = Atomics.load(state, 1);
      // TextDecoder rejects views over SharedArrayBuffer, so copy the
      // shared reply into a plain buffer before decoding it.
      const size = Math.max(0, Math.min(length, 8184));
      const bytes = new Uint8Array(size);
      bytes.set(new Uint8Array(sab, 8, size));
      const text = new TextDecoder().decode(bytes);
      if (status === 2) throw new Error(text || 'prompt failed');
      return text;
    };
    if (mode === 'run') {
      const result = await runRuns({
        ...options,
        fs: projectFs,
        loaded: request.loaded,
        extensionState: request.extensionState,
        endpoint: endpointClient ? { client: endpointClient } : undefined,
        prompt: promptFromHost,
        onOutput: (output: any) => post({ type: 'fx-event', event: { event: 'output', ...output } }),
      });
      endpointClient?.close();
      try {
        port?.close();
      } catch {
        // Port is already closed.
      }
      post({ type: 'fx-result', result });
    } else {
      const result = await runTests({
        ...options,
        fs: projectFs,
        loaded: request.loaded,
        extensionState: request.extensionState,
        prompt: promptFromHost,
        endpoint: endpointClient ? { client: endpointClient } : undefined,
        onEvent,
      });
      endpointClient?.close();
      try {
        port?.close();
      } catch {
        // Port is already closed.
      }
      post({ type: 'fx-result', result });
    }
  } catch (error: any) {
    post({
      type: 'fx-error',
      error: {
        name: error?.name ?? 'Error',
        message: error?.message ?? String(error),
        exitCode: error?.exitCode ?? error?.code,
      },
    });
  }
}
