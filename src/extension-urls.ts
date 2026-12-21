/**
 * Extension URL rules, matching the pinned PenguinMod VM.
 *
 * The VM accepts only http:, https:, data: and file: URLs, rewrites the old
 * penguinmod.site host to penguinmod.com, and redirects the old SharkPool
 * host to its GitHub Pages mirror.
 */
export const EXTENSION_URL_SCHEMES = ['https:', 'http:', 'data:', 'file:'];

/**
 * Default URLs for extension ids used without a project-supplied URL, matching
 * the PenguinMod VM's `tw-default-extension-urls` table.
 */
export const DEFAULT_EXTENSION_URLS: Readonly<Record<string, string>> = {
  audiostr: 'https://extensions.turbowarp.org/turboloader/audiostream.js',
  faceSensing: 'https://extensions.turbowarp.org/lab/face-sensing.js',
};

export function isExtensionUrl(value: unknown): boolean {
  try {
    const parsed = new URL(String(value));
    return EXTENSION_URL_SCHEMES.includes(parsed.protocol);
  } catch {
    return false;
  }
}

export interface RewrittenExtensionUrl {
  url: string;
  deprecated: boolean;
  rewritten: boolean;
}

/** Apply the same host rewrites as the VM, preserving the rest of the URL. */
export function rewriteExtensionUrl(value: string): RewrittenExtensionUrl {
  const original = String(value);
  if (!isExtensionUrl(original)) throw new Error(`Invalid extension URL: ${original}`);
  let url = original;
  let deprecated = false;
  if (url.includes('penguinmod.site')) {
    deprecated = true;
    url = url.replace('penguinmod.site', 'penguinmod.com');
  }
  if (url.includes('sharkpools-extensions.vercel.app')) {
    if (url.startsWith('https://')) {
      url = url.replace('sharkpools-extensions.vercel.app', 'sharkpool-sp.github.io/SharkPools-Extensions');
    }
  }
  return { url, deprecated, rewritten: url !== original };
}
