/**
 * POSIX-style path helpers for the browser.
 *
 * Project tools work with URLs and virtual filesystems, so every path in the
 * core is a plain, forward-slash string. Nothing here depends on `node:path`
 * or on the host OS.
 */

/** Collapse `.`/`..` segments and duplicate separators. */
export function normalizePath(input: string): string {
  const value = String(input ?? '').replace(/\\/g, '/');
  const absolute = value.startsWith('/');
  const parts: string[] = [];
  for (const part of value.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join('/');
  if (absolute) return `/${joined}`.replace(/\/$/, '') || '/';
  return joined || '.';
}

export function isAbsolutePath(path: string): boolean {
  return String(path).startsWith('/');
}

/** Resolve `path` against `base` (both POSIX-style). */
export function resolvePath(base: string, path: string): string {
  if (isAbsolutePath(path)) return normalizePath(path);
  return normalizePath(`${base}/${path}`);
}

export function joinPath(...parts: string[]): string {
  const joined = parts.filter((part) => part != null && part !== '').join('/');
  return normalizePath(joined);
}

export function dirname(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === '/' || normalized === '.') return normalized;
  const index = normalized.lastIndexOf('/');
  if (index < 0) return '.';
  if (index === 0) return '/';
  return normalized.slice(0, index);
}

export function basename(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === '/' || normalized === '.') return '';
  const index = normalized.lastIndexOf('/');
  return index < 0 ? normalized : normalized.slice(index + 1);
}

/** Extension including the leading dot, or `""` when there is none. */
export function extname(path: string): string {
  const name = basename(path);
  const index = name.lastIndexOf('.');
  if (index <= 0) return '';
  return name.slice(index);
}

export function relativePath(from: string, to: string): string {
  const a = normalizePath(from).split('/').filter(Boolean);
  const b = normalizePath(to).split('/').filter(Boolean);
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) {
    shared += 1;
  }
  const up = new Array(a.length - shared).fill('..');
  return [...up, ...b.slice(shared)].join('/') || '.';
}

/** Whether `child` is inside (or equal to) `parent`. */
export function isInside(parent: string, child: string): boolean {
  const p = normalizePath(parent);
  const c = normalizePath(child);
  return c === p || c.startsWith(p === '/' ? '/' : `${p}/`);
}

/** Ensure a path ends with a single trailing slash. */
export function withTrailingSlash(path: string): string {
  return path.endsWith('/') ? path : `${path}/`;
}
