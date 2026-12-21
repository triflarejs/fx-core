/**
 * Shared host blocks for `run()` and `test()`.
 *
 * Installs the `fxRun_*` primitives and registers their block info with the
 * VM. Callers supply the side-effect handlers (print, assert, prompt, endpoint
 * RPC). The VM only ever sees these primitives; sockets and host files stay in
 * the endpoint broker.
 */
import { CATALOG } from '../catalog.js';
import { fail } from './endpoints/result.js';

export interface HostBlockOptions {
  text?: (value: any, fallback?: string) => string;
  print?: (line: string) => void;
  warn?: (line: string) => void;
  error?: (line: string) => void;
  assertFailed?: (message: string) => void;
  prompt?: (message: string) => string;
  promptAsyncError?: () => Error;
  onPrompt?: (message: string, answer: string) => void;
  stop?: () => void;
  endpointCall?: (op: string, args: unknown[]) => any;
}

/** Stringify an optional input with a fallback for null and undefined. */
export function textArg(value: any, fallback = ''): string {
  return value === undefined || value === null ? fallback : String(value);
}

function truthy(value: any): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value ?? '').trim();
  return text !== '' && text !== '0' && !/^false$/i.test(text);
}

/**
 * Tell the VM's IR compiler about the run opcodes. Without this, the compiler
 * rejects extension-shaped opcodes even though their primitives are installed.
 */
export function registerRunBlockInfo(runtime: any): void {
  if (!Array.isArray(runtime._blockInfo)) return;
  const args = (names: string[]) => Object.fromEntries(names.map((name) => [name, { compilerInfo: {} }]));
  const blocks: any[] = [];
  for (const entry of Object.values(CATALOG) as any[]) {
    if (!entry.runOnly || typeof entry.opcode !== 'string' || !entry.opcode.startsWith('fxRun_')) continue;
    blocks.push({
      info: {
        opcode: entry.opcode.slice('fxRun_'.length),
        blockType: entry.kind === 'reporter' ? 'reporter' : 'command',
        arguments: args(Object.keys(entry.inputs ?? {})),
      },
    });
  }
  blocks.push({
    info: {
      opcode: 'discard',
      blockType: 'command',
      arguments: args(['VALUE']),
    },
  });
  runtime._blockInfo.unshift({
    id: 'fxRun',
    name: 'Run',
    blocks,
  });
}

/** Install the `fxRun_*` primitives and block metadata on a VM runtime. */
export function installHostBlocks(runtime: any, options: HostBlockOptions = {}): void {
  if (!runtime?._primitives) throw new TypeError('installHostBlocks needs a VM runtime with _primitives');
  const text = options.text ?? textArg;
  const endpointCall =
    options.endpointCall ??
    ((_op: string, _args: unknown[]) =>
      Promise.resolve(JSON.stringify(fail('unsupported', 'Endpoints are not available in this runtime'))));
  const emitError = (line: string) => options.error?.(line);
  const emitAssert = (line: string) => options.assertFailed?.(line);

  Object.assign(runtime._primitives, {
    fxRun_print(args: any) {
      const line = String(args?.TEXT ?? '');
      options.print?.(line);
    },
    fxRun_warn(args: any) {
      const line = String(args?.TEXT ?? '');
      options.warn?.(line);
    },
    fxRun_error(args: any) {
      const line = String(args?.TEXT ?? '');
      emitError(line);
    },
    fxRun_assert(args: any) {
      if (truthy(args?.CONDITION)) return;
      const line = String(args?.MESSAGE ?? '').trim() || 'assertion failed during the run';
      emitAssert(line);
    },
    fxRun_prompt(args: any) {
      const message = String(args?.TEXT ?? '');
      if (!options.prompt) {
        options.onPrompt?.(message, '');
        return '';
      }
      const raw: any = options.prompt(message);
      if (raw && typeof raw.then === 'function') {
        const error =
          options.promptAsyncError?.() ?? new Error('run.prompt needs a synchronous prompt in this runtime');
        error.name ||= 'RunError';
        throw error;
      }
      const answer = String(raw ?? '');
      options.onPrompt?.(message, answer);
      return answer;
    },
    fxRun_stop() {
      options.stop?.();
    },
    fxRun_discard(_args: any) {
      // The reporter input has already run; its value is ignored.
    },
    fxRun_http_listen(args: any) {
      return endpointCall('http.listen', [text(args?.ADDRESS), text(args?.OPTIONS, '{}')]);
    },
    fxRun_http_info(args: any) {
      return endpointCall('http.info', [text(args?.SERVER)]);
    },
    fxRun_http_accept(args: any) {
      return endpointCall('http.accept', [text(args?.SERVER), args?.TIMEOUT ?? 0]);
    },
    fxRun_http_requestInfo(args: any) {
      return endpointCall('http.requestInfo', [text(args?.REQUEST)]);
    },
    fxRun_http_body(args: any) {
      return endpointCall('http.body', [text(args?.REQUEST), text(args?.ENCODING, 'utf8')]);
    },
    fxRun_http_respond(args: any) {
      return endpointCall('http.respond', [
        text(args?.REQUEST),
        args?.STATUS ?? 200,
        text(args?.HEADERS, '{}'),
        text(args?.BODY),
        text(args?.ENCODING, 'utf8'),
      ]);
    },
    fxRun_http_close(args: any) {
      return endpointCall('http.close', [text(args?.SERVER)]);
    },
    fxRun_http_fetch(args: any) {
      return endpointCall('http.fetch', [
        text(args?.METHOD),
        text(args?.URL),
        text(args?.HEADERS, '{}'),
        text(args?.BODY),
        text(args?.ENCODING, 'utf8'),
      ]);
    },
    fxRun_http_responseInfo(args: any) {
      return endpointCall('http.responseInfo', [text(args?.RESPONSE)]);
    },
    fxRun_http_responseBody(args: any) {
      return endpointCall('http.responseBody', [text(args?.RESPONSE), text(args?.ENCODING, 'utf8')]);
    },
    fxRun_http_release(args: any) {
      return endpointCall('http.release', [text(args?.RESPONSE)]);
    },
    fxRun_net_listen(args: any) {
      return endpointCall('net.listen', [text(args?.ADDRESS), text(args?.OPTIONS, '{}')]);
    },
    fxRun_net_info(args: any) {
      return endpointCall('net.info', [text(args?.SERVER)]);
    },
    fxRun_net_accept(args: any) {
      return endpointCall('net.accept', [text(args?.SERVER), args?.TIMEOUT ?? 0]);
    },
    fxRun_net_connect(args: any) {
      return endpointCall('net.connect', [text(args?.ADDRESS), text(args?.OPTIONS, '{}')]);
    },
    fxRun_net_read(args: any) {
      return endpointCall('net.read', [
        text(args?.CONNECTION),
        args?.MAX ?? 65536,
        args?.TIMEOUT ?? 0,
        text(args?.ENCODING, 'utf8'),
      ]);
    },
    fxRun_net_write(args: any) {
      return endpointCall('net.write', [text(args?.CONNECTION), text(args?.DATA), text(args?.ENCODING, 'utf8')]);
    },
    fxRun_net_close(args: any) {
      return endpointCall('net.close', [text(args?.CONNECTION)]);
    },
    fxRun_net_closeServer(args: any) {
      return endpointCall('net.closeServer', [text(args?.SERVER)]);
    },
    fxRun_fs_read(args: any) {
      return endpointCall('fs.read', [text(args?.MOUNT), text(args?.PATH), text(args?.ENCODING, 'utf8')]);
    },
    fxRun_fs_write(args: any) {
      return endpointCall('fs.write', [
        text(args?.MOUNT),
        text(args?.PATH),
        text(args?.DATA),
        text(args?.ENCODING, 'utf8'),
      ]);
    },
    fxRun_fs_list(args: any) {
      return endpointCall('fs.list', [text(args?.MOUNT), text(args?.PATH)]);
    },
    fxRun_fs_stat(args: any) {
      return endpointCall('fs.stat', [text(args?.MOUNT), text(args?.PATH)]);
    },
    fxRun_fs_mkdir(args: any) {
      return endpointCall('fs.mkdir', [text(args?.MOUNT), text(args?.PATH), text(args?.OPTIONS, '{}')]);
    },
    fxRun_fs_remove(args: any) {
      return endpointCall('fs.remove', [text(args?.MOUNT), text(args?.PATH), text(args?.OPTIONS, '{}')]);
    },
    fxRun_fs_rename(args: any) {
      return endpointCall('fs.rename', [text(args?.MOUNT), text(args?.FROM), text(args?.TO)]);
    },
    fxRun_host_call(args: any) {
      return endpointCall('host.call', [text(args?.NAME), text(args?.METHOD), text(args?.ARGS, '{}')]);
    },
  });
  registerRunBlockInfo(runtime);
}
