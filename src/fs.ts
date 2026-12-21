/**
 * The filesystem contract the browser-facing tools use.
 *
 * Everything is synchronous and path-addressed, matching how builds
 * pipeline is written. A browser supplies files in one of three ways:
 *
 * - `createMemoryFs()` — an in-memory tree, ideal for editors and tests;
 * - `createFileSystemAccessFs()` (see `browser-fs.ts`) — a live directory
 *   handle from the File System Access API;
 * - any custom implementation, e.g. a virtual workspace or a server bridge.
 *
 * Paths are POSIX-style absolute strings (start with `/`).
 */
import { basename, dirname, isInside, joinPath, normalizePath, relativePath, resolvePath } from './paths.js';

export interface FileStat {
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
}

export interface ProjectFs {
  exists(path: string): boolean;
  isDirectory(path: string): boolean;
  readText(path: string): string;
  readBytes(path: string): Uint8Array;
  writeText(path: string, text: string): void;
  writeBytes(path: string, data: Uint8Array): void;
  /** Remove a file or directory tree. Missing paths are ignored. */
  remove(path: string): void;
  /** Direct child paths of a directory, sorted. */
  list(path: string): string[];
  /** Every file beneath a directory, recursively, sorted. */
  listFiles(path: string, recursive?: boolean): string[];
  stat(path: string): FileStat | null;
  /** Create a directory and its parents. */
  mkdir(path: string): void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Entry {
  data?: Uint8Array;
  directory: boolean;
  mtimeMs: number;
}

/** An in-memory project tree. */
export class MemoryFs implements ProjectFs {
  private entries = new Map<string, Entry>();
  readonly root: string;

  constructor(files: Record<string, string | Uint8Array> = {}, root = '/') {
    this.root = normalizePath(root);
    this.entries.set(this.root, { directory: true, mtimeMs: Date.now() });
    for (const [path, data] of Object.entries(files)) {
      const full = resolvePath(this.root, path);
      if (typeof data === 'string') this.writeText(full, data);
      else this.writeBytes(full, data);
    }
  }

  exists(path: string): boolean {
    return this.entries.has(this.key(path));
  }

  isDirectory(path: string): boolean {
    return this.entries.get(this.key(path))?.directory ?? false;
  }

  readText(path: string): string {
    return decoder.decode(this.readBytes(path));
  }

  readBytes(path: string): Uint8Array {
    const entry = this.entries.get(this.key(path));
    if (!entry) throw new Error(`ENOENT: ${this.key(path)}`);
    if (entry.directory) throw new Error(`EISDIR: ${this.key(path)} is a directory`);
    return entry.data as Uint8Array;
  }

  writeText(path: string, text: string): void {
    this.writeBytes(path, encoder.encode(text));
  }

  writeBytes(path: string, data: Uint8Array): void {
    const key = this.key(path);
    this.ensureParent(key);
    this.entries.set(key, {
      data: data.slice(),
      directory: false,
      mtimeMs: Date.now(),
    });
  }

  remove(path: string): void {
    const key = this.key(path);
    for (const existing of [...this.entries.keys()]) {
      if (isInside(key, existing)) this.entries.delete(existing);
    }
  }

  list(path: string): string[] {
    const key = this.key(path);
    const prefix = key === '/' ? '/' : `${key}/`;
    const children = new Set<string>();
    for (const existing of this.entries.keys()) {
      if (existing === key || !existing.startsWith(prefix)) continue;
      const rest = existing.slice(prefix.length);
      const child = rest.split('/')[0] as string;
      children.add(rest.includes('/') ? joinPath(key, child) : existing);
    }
    return [...children].sort();
  }

  listFiles(path: string, recursive = true): string[] {
    const key = this.key(path);
    const prefix = key === '/' ? '/' : `${key}/`;
    const files: string[] = [];
    for (const [existing, entry] of this.entries) {
      if (entry.directory || existing === key) continue;
      if (!existing.startsWith(prefix)) continue;
      if (!recursive && existing.slice(prefix.length).includes('/')) continue;
      files.push(existing);
    }
    return files.sort();
  }

  stat(path: string): FileStat | null {
    const entry = this.entries.get(this.key(path));
    if (!entry) return null;
    return {
      isDirectory: entry.directory,
      size: entry.data?.length ?? 0,
      mtimeMs: entry.mtimeMs,
    };
  }

  mkdir(path: string): void {
    const key = this.key(path);
    let current = key;
    const missing: string[] = [];
    while (!this.entries.has(current)) {
      missing.unshift(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    for (const directory of missing) {
      this.entries.set(directory, { directory: true, mtimeMs: Date.now() });
    }
  }

  /** Project-relative path for display and config lookup. */
  relative(path: string): string {
    return relativePath(this.root, path);
  }

  private key(path: string): string {
    const normalized = resolvePath(this.root, path);
    if (!isInside(this.root, normalized)) throw new Error(`Path escapes the project root: ${path}`);
    return normalized;
  }

  private ensureParent(key: string): void {
    const parent = dirname(key);
    if (parent === key) return;
    this.mkdir(parent);
  }
}

export function createMemoryFs(files: Record<string, string | Uint8Array> = {}, root = '/'): MemoryFs {
  return new MemoryFs(files, root);
}

/** Names of the direct children of a directory, for display. */
export function listNames(fs: ProjectFs, path: string): string[] {
  return fs.list(path).map((child) => basename(child));
}
