/**
 * Browser VM worker entry. Runs tests or a project inside a dedicated Worker.
 */
import { decodeBase64 } from '../../base64.js';
import { createProjectFileSet } from '../../project-files.js';
import { runTests } from '../../test/runner.js';
import { runRuns } from '../../run/runner.js';
import { installVendoredVm } from '../../vm.js';
import { setProjectLoader } from '../types.js';
import { loadProjectInVm } from '../../vm.js';

const scope: any = globalThis as any;

async function install(): Promise<void> {
  await installVendoredVm();
  setProjectLoader((sb3, options) => loadProjectInVm(sb3, options));
}

let ready: Promise<void> | null = null;

scope.addEventListener('message', (event: MessageEvent) => {
  const request = event.data;
  if (!request || request.type !== 'fx-execute') return;
  void handle(request);
});

async function handle(request: any): Promise<void> {
  const { id, mode, files } = request;
  const post = (message: any) => scope.postMessage({ ...message, id });
  try {
    ready ??= install();
    await ready;
    const { fs: projectFs } = createProjectFileSet(
      (files ?? []).map((file: any) => ({
        path: file.path,
        bytes: decodeBase64(file.bytes),
      })),
    );
    const onEvent = (event: any) => post({ type: 'fx-event', event });
    if (mode === 'run') {
      const result = await runRuns({
        ...(request.options ?? {}),
        fs: projectFs,
        loaded: request.loaded,
        extensionState: request.extensionState,
        prompt: (message: string) => {
          if (typeof SharedArrayBuffer !== 'function') {
            post({ type: 'fx-prompt', message });
            throw new Error('run.prompt needs SharedArrayBuffer support in this browser worker');
          }
          const sab = new SharedArrayBuffer(8192);
          const state = new Int32Array(sab, 0, 2);
          post({ type: 'fx-prompt', message, sab });
          Atomics.wait(state, 0, 0);
          const status = Atomics.load(state, 0);
          const length = Atomics.load(state, 1);
          const text = new TextDecoder().decode(new Uint8Array(sab, 8, Math.max(0, Math.min(length, 8184))));
          if (status === 2) throw new Error(text || 'prompt failed');
          return text;
        },
        onOutput: (output: any) => post({ type: 'fx-event', event: { event: 'output', ...output } }),
      });
      post({ type: 'fx-result', result });
    } else {
      const result = await runTests({
        ...(request.options ?? {}),
        fs: projectFs,
        loaded: request.loaded,
        extensionState: request.extensionState,
        onEvent,
      });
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
