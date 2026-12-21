export const __rspack_esm_ids = ["dist_browser-sandbox_js"];
export const __webpack_modules__ = {
"./dist/browser-sandbox.js"(__unused_rspack___webpack_module__, __webpack_exports__, __webpack_require__) {
__webpack_require__.r(__webpack_exports__);
__webpack_require__.d(__webpack_exports__, {
  createIframeEvaluator: () => (createIframeEvaluator)
});
/* import */ var _extensions_js__rspack_import_0 = /*#__PURE__*/ __webpack_require__("./dist/extensions.js");
/**
 * Browser iframe sandbox for extension evaluation.
 *
 * Each evaluation gets a fresh `<iframe sandbox="allow-scripts">` with a strict
 * CSP, so extension code runs in an opaque origin with no DOM, storage or
 * network access to the host. Only JSON results cross the boundary through
 * `postMessage`.
 *
 * The sandbox reuses the `Scratch.*` shims from `extensions.ts` by serializing
 * them into the frame, so an extension sees exactly the same API surface as the
 * translation layer expects.
 */

const RESULT = 'fx-extension-result';
const ERROR = 'fx-extension-error';
/** Build the self-contained script that runs inside the frame. */
function sandboxScript(source, unsandboxed, token) {
    const shims = Object.entries({
        BlockType: _extensions_js__rspack_import_0.BlockType,
        ArgumentType: _extensions_js__rspack_import_0.ArgumentType,
        ArgumentAlignment: _extensions_js__rspack_import_0.ArgumentAlignment,
        BlockShape: _extensions_js__rspack_import_0.BlockShape,
        NotchShape: _extensions_js__rspack_import_0.NotchShape,
        TargetType: _extensions_js__rspack_import_0.TargetType,
        Clone: _extensions_js__rspack_import_0.Clone,
        Color: _extensions_js__rspack_import_0.Color,
        Cast: _extensions_js__rspack_import_0.Cast,
    })
        .map(([name, value]) => `const ${name} = ${_extensions_js__rspack_import_0.shimSource(value)};`)
        .join('\n');
    return `
"use strict";
${shims}
const permissive = ${_extensions_js__rspack_import_0.permissive.toString()};
const makeSandbox = ${_extensions_js__rspack_import_0.makeSandbox.toString()};
const registered = [];
const sandbox = makeSandbox(registered, {unsandboxed: ${unsandboxed}});
// A frame's window, self, document and location are read-only or have
// navigation setters, so Object.assign(globalThis, sandbox) throws here (or
// navigates the frame). Install the rest one key at a time and leave those
// frame-owned globals alone; the frame is already an opaque-origin sandbox.
for (const name of Object.keys(sandbox)) {
  if (name === "window" || name === "self" || name === "globalThis" || name === "document" || name === "location") continue;
  try {
    Object.defineProperty(globalThis, name, {value: sandbox[name], writable: true, configurable: true});
  } catch {
    try { globalThis[name] = sandbox[name]; } catch {}
  }
}
const post = (payload) => parent.postMessage(Object.assign({token: ${JSON.stringify(token)}}, payload), "*");
try {
  (0, eval)(${JSON.stringify(source)});
  const infos = [];
  for (const extension of registered) {
    if (!extension) continue;
    infos.push(typeof extension.getInfo === "function" ? extension.getInfo() : extension);
  }
  post({type: ${JSON.stringify(RESULT)}, infos: JSON.parse(JSON.stringify(infos))});
} catch (error) {
  post({
    type: ${JSON.stringify(ERROR)},
    message: String((error && error.message) || error),
    code: (error && error.code) || null,
  });
}
`;
}
/**
 * Create the default browser evaluator.
 *
 * Every call builds a new frame and destroys it afterwards, so one extension
 * cannot observe another and a hung evaluation cannot block later ones.
 */
function createIframeEvaluator(options = {}) {
    const timeout = options.timeout ?? 5000;
    return {
        evaluate(source, _filename, { unsandboxed }) {
            const doc = options.document ?? globalThis.document;
            if (!doc)
                return Promise.reject(new Error('iframe sandbox needs a document'));
            const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
            const frame = doc.createElement('iframe');
            frame.setAttribute('sandbox', 'allow-scripts');
            frame.setAttribute('aria-hidden', 'true');
            frame.style.display = 'none';
            const csp = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; connect-src 'none'";
            frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><script>${sandboxScript(source, unsandboxed, token)}</script>`;
            return new Promise((resolve, reject) => {
                let settled = false;
                const cleanup = () => {
                    settled = true;
                    clearTimeout(timer);
                    globalThis.removeEventListener('message', onMessage);
                    frame.remove();
                };
                const onMessage = (event) => {
                    if (settled || event.source !== frame.contentWindow)
                        return;
                    const data = event.data;
                    if (!data || data.token !== token)
                        return;
                    if (data.type === RESULT) {
                        cleanup();
                        resolve(Array.isArray(data.infos) ? data.infos : []);
                    }
                    else if (data.type === ERROR) {
                        const error = new Error(typeof data.message === 'string' ? data.message : 'extension evaluation failed');
                        if (data.code)
                            error.code = data.code;
                        cleanup();
                        reject(error);
                    }
                };
                const timer = setTimeout(() => {
                    if (settled)
                        return;
                    const error = new Error('extension execution timed out');
                    error.code = 'EXTENSION_TIMEOUT';
                    cleanup();
                    reject(error);
                }, timeout);
                globalThis.addEventListener('message', onMessage);
                doc.body.append(frame);
            });
        },
    };
}
//# sourceMappingURL=browser-sandbox.js.map

},

};
