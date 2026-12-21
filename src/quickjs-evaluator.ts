/**
 * QuickJS extension evaluator for hosts without a DOM.
 *
 * Browsers evaluate extensions in an iframe (`browser-sandbox.ts`). Node has no
 * document, so this evaluator mirrors the Fx sandbox: extension source runs inside
 * a QuickJS runtime with a wall-clock limit, the same `Scratch.*` shims, and
 * JSON as the only value that crosses back. Extensions never see a host
 * function, `process`, `require` or the filesystem.
 */
import { getQuickJS } from 'quickjs-emscripten';
import {
  ArgumentAlignment,
  ArgumentType,
  BlockShape,
  BlockType,
  Cast,
  Clone,
  Color,
  NotchShape,
  TargetType,
  makeSandbox,
  permissive,
  shimSource,
  type ExtensionEvaluator,
  type ExtensionInfo,
} from './extensions.js';

export interface QuickJsEvaluatorOptions {
  /** Wall-clock limit for one evaluation, in milliseconds. Defaults to 5000. */
  timeout?: number;
  /** QuickJS heap limit in bytes. Defaults to 64 MiB. */
  memoryLimit?: number;
  /** QuickJS stack limit in bytes. Defaults to 1 MiB. */
  stackSize?: number;
}

/**
 * Create an evaluator backed by a fresh QuickJS runtime per evaluation.
 *
 * Each call gets its own context, so a failing or misbehaving extension cannot
 * leak state into the next one.
 */
export function createQuickJsEvaluator(options: QuickJsEvaluatorOptions = {}): ExtensionEvaluator {
  const timeout = options.timeout ?? 5000;
  const memoryLimit = options.memoryLimit ?? 64 * 1024 * 1024;
  const stackSize = options.stackSize ?? 1024 * 1024;

  return {
    async evaluate(source, filename, { unsandboxed }) {
      const QuickJS = await getQuickJS();
      const runtime = QuickJS.newRuntime();
      runtime.setMemoryLimit(memoryLimit);
      runtime.setMaxStackSize(stackSize);
      const deadline = Date.now() + timeout;
      runtime.setInterruptHandler(() => Date.now() >= deadline);
      const context = runtime.newContext();
      try {
        // Every shim is created inside QuickJS. Only source text goes in and
        // JSON text comes out; the host never hands over a live object.
        const shims = Object.entries({
          BlockType,
          ArgumentType,
          ArgumentAlignment,
          BlockShape,
          NotchShape,
          TargetType,
          Clone,
          Color,
          Cast,
        })
          .map(([name, value]) => `const ${name} = ${shimSource(value)};`)
          .join('\n');
        const result = context.evalCode(
          `(() => {
            ${shims}
            ${permissive.toString()}
            ${makeSandbox.toString()}
            const registered = [];
            Object.assign(globalThis, makeSandbox(registered, {unsandboxed: ${unsandboxed}}));
            const evaluate = eval;
            const stringify = JSON.stringify;
            evaluate(${JSON.stringify(source)});
            const infos = [];
            for (const extension of registered) {
              if (!extension) continue;
              infos.push(typeof extension.getInfo === "function" ? extension.getInfo() : extension);
            }
            return stringify(infos);
          })()`,
          filename,
        );
        try {
          if (result.error) {
            const error = context.dump(result.error) as any;
            const timedOut = Date.now() >= deadline;
            const failure: any = new Error(
              timedOut ? 'extension execution timed out' : error?.message || 'extension evaluation failed',
            );
            if (timedOut) failure.code = 'EXTENSION_TIMEOUT';
            throw failure;
          }
          return JSON.parse(context.getString(result.value)) as ExtensionInfo[];
        } finally {
          result.dispose();
        }
      } finally {
        context.dispose();
        runtime.dispose();
      }
    },
  };
}
