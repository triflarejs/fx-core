/**
 * Load a classic (non-module) script into the current page.
 *
 * The vendored VM and Packager bundles are IIFEs that attach their exports to
 * `globalThis`; they cannot be imported as ES modules. A host-served URL can
 * point at any CDN or asset copy of the bundle.
 */
export function loadClassicScript(url: string | URL): Promise<void> {
  const href = String(url);
  if (typeof document === 'undefined')
    return Promise.reject(
      new Error(
        `Cannot load ${href}: classic scripts need a document. In a worker, fetch the bundle and evaluate it, then call createBrowserVm()/setProjectLoader().`,
      ),
    );
  const existing = Array.from(document.querySelectorAll<HTMLScriptElement>('script[data-fx-bundle]')).find(
    (script) => script.dataset.fxBundle === href,
  );
  if (existing?.dataset.fxLoaded === 'true') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = existing ?? document.createElement('script');
    script.src = href;
    script.async = true;
    script.dataset.fxBundle = href;
    script.addEventListener('load', () => {
      script.dataset.fxLoaded = 'true';
      resolve();
    });
    script.addEventListener('error', () => reject(new Error(`Could not load ${href}`)));
    if (!existing) document.head.appendChild(script);
  });
}
