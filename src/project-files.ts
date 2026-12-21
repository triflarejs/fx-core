/**
 * Virtual project file sets.
 *
 * The public functions accept an array of files with project-relative paths.
 * Text is UTF-8; binary data is `Uint8Array`. Node `Buffer` values are accepted
 * because they are `Uint8Array` subclasses, but the core always copies them to
 * plain `Uint8Array` values.
 */
import { MemoryFs } from './fs.js';

export interface ProjectFileInput {
  path: string;
  text?: string;
  bytes?: Uint8Array;
}

export type FileSet =
  ProjectFileInput[] | Record<string, string | Uint8Array> | Iterable<ProjectFileInput | [string, string | Uint8Array]>;

export interface ProjectFileSet {
  fs: MemoryFs;
  paths: string[];
}

const encoder = new TextEncoder();

/** Normalize a project-relative path to `/dir/file` form. */
export function normalizeProjectPath(path: unknown): string {
  const raw = String(path ?? '').replace(/\\/g, '/');
  if (!raw || raw.endsWith('/')) throw new Error(`Invalid project file path: ${JSON.stringify(path)}`);
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('//'))
    throw new Error(`Project paths must be relative: ${JSON.stringify(path)}`);
  const segments: string[] = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) throw new Error(`Path escapes the project root: ${JSON.stringify(path)}`);
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  if (segments.length === 0) throw new Error(`Invalid project file path: ${JSON.stringify(path)}`);
  return `/${segments.join('/')}`;
}

/** Convert an internal absolute virtual path back to a project-relative path. */
export function projectRelativePath(path: string): string {
  return String(path).replace(/^\/+/, '');
}

function copyBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  throw new TypeError('Project file data must be text or bytes');
}

/** Build an in-memory file set from the public `files` input. */
export function createProjectFileSet(files: FileSet = []): ProjectFileSet {
  const fs = new MemoryFs({}, '/');
  const paths: string[] = [];
  const add = (path: string, text?: string, bytes?: Uint8Array) => {
    const normalized = normalizeProjectPath(path);
    if (text != null && bytes != null)
      throw new Error(`Project file ${JSON.stringify(path)} must provide text or bytes, not both`);
    if (text == null && bytes == null) throw new Error(`Project file ${JSON.stringify(path)} has no content`);
    const data = bytes != null ? copyBytes(bytes) : encoder.encode(String(text));
    fs.writeBytes(normalized, data);
    if (!paths.includes(normalized)) paths.push(normalized);
  };

  if (Array.isArray(files)) {
    for (const file of files) {
      if (!file || typeof file !== 'object' || Array.isArray(file))
        throw new TypeError('Each project file must be { path, text } or { path, bytes }');
      add(file.path, file.text, file.bytes);
    }
  } else if (files && typeof (files as any)[Symbol.iterator] === 'function') {
    for (const entry of files as Iterable<ProjectFileInput | [string, string | Uint8Array]>) {
      if (Array.isArray(entry)) {
        const [path, value] = entry;
        if (typeof value === 'string') add(path, value);
        else add(path, undefined, value);
      } else {
        add(entry.path, entry.text, entry.bytes);
      }
    }
  } else if (files && typeof files === 'object') {
    for (const [path, value] of Object.entries(files)) {
      if (typeof value === 'string') add(path, value);
      else add(path, undefined, value as Uint8Array);
    }
  } else {
    throw new TypeError('Project files must be an array, map or iterable');
  }

  paths.sort();
  return { fs, paths };
}
