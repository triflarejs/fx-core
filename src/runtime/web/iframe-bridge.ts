/**
 * Page-side iframe helper for browser DOM extensions.
 *
 * Creates a hidden iframe with `sandbox="allow-scripts"` and the same denied
 * feature policy as PenguinMod, and relays messages between the page and the
 * iframe. Host pages can use this when an extension needs DOM APIs.
 */
const FEATURE_POLICY: Record<string, string> = {
  accelerometer: "'none'",
  'ambient-light-sensor': "'none'",
  battery: "'none'",
  camera: "'none'",
  'display-capture': "'none'",
  'document-domain': "'none'",
  'encrypted-media': "'none'",
  fullscreen: "'none'",
  geolocation: "'none'",
  gyroscope: "'none'",
  magnetometer: "'none'",
  microphone: "'none'",
  midi: "'none'",
  payment: "'none'",
  'picture-in-picture': "'none'",
  'publickey-credentials-get': "'none'",
  'speaker-selection': "'none'",
  usb: "'none'",
  vibrate: "'none'",
  vr: "'none'",
  'screen-wake-lock': "'none'",
  'web-share': "'none'",
  'interest-cohort': "'none'",
};

export function featureAllow(): string {
  return Object.entries(FEATURE_POLICY)
    .map(([name, value]) => `${name} ${value}`)
    .join('; ');
}

export interface ExtensionIframe {
  iframe: HTMLIFrameElement;
  postMessage(message: unknown): void;
  dispose(): void;
}

/** Create a hidden sandboxed iframe and relay messages to it. */
export function createExtensionIframe(
  source: string,
  onMessage: (message: unknown) => void,
  options: { document?: Document } = {},
): ExtensionIframe {
  const doc = options.document ?? globalThis.document;
  if (!doc) throw new Error('iframe extensions need a document');
  const iframe = doc.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('allow', featureAllow());
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.display = 'none';
  const token = `fx-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const csp = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; connect-src 'none'";
  iframe.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><script>
    const token = ${JSON.stringify(token)};
    window.addEventListener('message', (event) => {
      if (!event.data || event.data.fx !== token) return;
      window.parent.postMessage({ fx: token, reply: true, message: event.data.message }, '*');
    });
    window.parent.postMessage({ fx: token, ready: true }, '*');
    try { (0, eval)(${JSON.stringify(source)}); }
    catch (error) { window.parent.postMessage({ fx: token, error: String(error && error.message || error) }, '*'); }
  </script>`;
  const listener = (event: MessageEvent) => {
    if (event.source !== iframe.contentWindow) return;
    if (!event.data || event.data.fx !== token) return;
    onMessage(event.data.message ?? event.data);
  };
  globalThis.addEventListener('message', listener);
  doc.body.append(iframe);
  return {
    iframe,
    postMessage(message: unknown) {
      iframe.contentWindow?.postMessage({ fx: token, message }, '*');
    },
    dispose() {
      globalThis.removeEventListener('message', listener);
      iframe.remove();
    },
  };
}
