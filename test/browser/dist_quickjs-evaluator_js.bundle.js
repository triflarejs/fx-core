export const __rspack_esm_ids = ["dist_quickjs-evaluator_js"];
export const __webpack_modules__ = {
"./dist/quickjs-evaluator.js"(__unused_rspack___webpack_module__, __webpack_exports__, __webpack_require__) {
__webpack_require__.r(__webpack_exports__);
__webpack_require__.d(__webpack_exports__, {
  createQuickJsEvaluator: () => (createQuickJsEvaluator)
});
/* import */ var quickjs_emscripten__rspack_import_0 = /*#__PURE__*/ __webpack_require__("./node_modules/quickjs-emscripten/dist/index.mjs");
/* import */ var _extensions_js__rspack_import_1 = /*#__PURE__*/ __webpack_require__("./dist/extensions.js");
/**
 * QuickJS extension evaluator for hosts without a DOM.
 *
 * Browsers evaluate extensions in an iframe (`browser-sandbox.ts`). Node has no
 * document, so this evaluator mirrors the Fx sandbox: extension source runs inside
 * a QuickJS runtime with a wall-clock limit, the same `Scratch.*` shims, and
 * JSON as the only value that crosses back. Extensions never see a host
 * function, `process`, `require` or the filesystem.
 */


/**
 * Create an evaluator backed by a fresh QuickJS runtime per evaluation.
 *
 * Each call gets its own context, so a failing or misbehaving extension cannot
 * leak state into the next one.
 */
function createQuickJsEvaluator(options = {}) {
    const timeout = options.timeout ?? 5000;
    const memoryLimit = options.memoryLimit ?? 64 * 1024 * 1024;
    const stackSize = options.stackSize ?? 1024 * 1024;
    return {
        async evaluate(source, filename, { unsandboxed }) {
            const QuickJS = await quickjs_emscripten__rspack_import_0.getQuickJS();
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
                    BlockType: _extensions_js__rspack_import_1.BlockType,
                    ArgumentType: _extensions_js__rspack_import_1.ArgumentType,
                    ArgumentAlignment: _extensions_js__rspack_import_1.ArgumentAlignment,
                    BlockShape: _extensions_js__rspack_import_1.BlockShape,
                    NotchShape: _extensions_js__rspack_import_1.NotchShape,
                    TargetType: _extensions_js__rspack_import_1.TargetType,
                    Clone: _extensions_js__rspack_import_1.Clone,
                    Color: _extensions_js__rspack_import_1.Color,
                    Cast: _extensions_js__rspack_import_1.Cast,
                })
                    .map(([name, value]) => `const ${name} = ${_extensions_js__rspack_import_1.shimSource(value)};`)
                    .join('\n');
                const result = context.evalCode(`(() => {
            ${shims}
            ${_extensions_js__rspack_import_1.permissive.toString()}
            ${_extensions_js__rspack_import_1.makeSandbox.toString()}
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
          })()`, filename);
                try {
                    if (result.error) {
                        const error = context.dump(result.error);
                        const timedOut = Date.now() >= deadline;
                        const failure = new Error(timedOut ? 'extension execution timed out' : error?.message || 'extension evaluation failed');
                        if (timedOut)
                            failure.code = 'EXTENSION_TIMEOUT';
                        throw failure;
                    }
                    return JSON.parse(context.getString(result.value));
                }
                finally {
                    result.dispose();
                }
            }
            finally {
                context.dispose();
                runtime.dispose();
            }
        },
    };
}
//# sourceMappingURL=quickjs-evaluator.js.map

},

};
