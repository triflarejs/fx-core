/**
 * ZIP archive helpers built on JSZip.
 *
 * Archives are deterministic: every entry uses the same fixed date and entries
 * are inserted in sorted order. Input and output are plain `Uint8Array`.
 */
import JSZip from 'jszip';
import { stringifyExtendedJson } from './extended-json.js';

/** Upper bound on a single entry and on the total uncompressed archive. */
export const MAX_UNCOMPRESSED_SIZE = 512 * 1024 * 1024;
export const MAX_ARCHIVE_UNCOMPRESSED_SIZE = 512 * 1024 * 1024;

// A fixed local date keeps ZIP headers stable in every timezone.
const FIXED_DATE = new Date(2024, 0, 1, 0, 0, 0);

const encoder = new TextEncoder();

export type AssetMap = Map<string, Uint8Array> | Record<string, Uint8Array> | Iterable<[string, Uint8Array]>;

function assetEntries(assets?: AssetMap): Array<[string, Uint8Array]> {
  if (!assets) return [];
  if (assets instanceof Map) return [...assets.entries()];
  if (typeof (assets as any)[Symbol.iterator] === 'function') return [...(assets as Iterable<[string, Uint8Array]>)];
  return Object.entries(assets as Record<string, Uint8Array>);
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('Archive data must be a Uint8Array or string');
}

/** Pack project JSON and assets into a deterministic `.pmp`/`.sb3` archive. */
export async function packProject(project: unknown, assets?: AssetMap): Promise<Uint8Array> {
  const zip = new JSZip();
  const projectData = encoder.encode(stringifyExtendedJson(project));
  const entries = assetEntries(assets)
    .filter(([name]) => name !== 'project.json')
    .map(([name, data]) => [name, toBytes(data)] as [string, Uint8Array])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  let total = projectData.length;
  if (projectData.length > MAX_UNCOMPRESSED_SIZE)
    throw new Error(`ZIP entry "project.json" exceeds the ${MAX_UNCOMPRESSED_SIZE}-byte size limit`);
  for (const [name, data] of entries) {
    if (data.length > MAX_UNCOMPRESSED_SIZE)
      throw new Error(`ZIP entry "${name}" exceeds the ${MAX_UNCOMPRESSED_SIZE}-byte size limit`);
    total += data.length;
    if (total > MAX_ARCHIVE_UNCOMPRESSED_SIZE)
      throw new Error(`ZIP archive exceeds the ${MAX_ARCHIVE_UNCOMPRESSED_SIZE}-byte size limit`);
  }
  zip.file('project.json', projectData, {
    date: FIXED_DATE,
    createFolders: false,
  });
  for (const [name, data] of entries) {
    zip.file(name, data, { date: FIXED_DATE, createFolders: false });
  }
  return zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
    platform: 'DOS',
  });
}

/** Read a `.pmp`/`.sb3` archive into a name -> bytes map. */
export async function unpackProject(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('unpackProject expects a Uint8Array');
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const out = new Map<string, Uint8Array>();
  let total = 0;
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const data = await entry.async('uint8array');
    if (data.length > MAX_UNCOMPRESSED_SIZE)
      throw new Error(`ZIP entry "${name}" exceeds the ${MAX_UNCOMPRESSED_SIZE}-byte size limit`);
    total += data.length;
    if (total > MAX_ARCHIVE_UNCOMPRESSED_SIZE)
      throw new Error(`ZIP archive exceeds the ${MAX_ARCHIVE_UNCOMPRESSED_SIZE}-byte size limit`);
    out.set(name, data);
  }
  return out;
}

/** Pack a project and its assets, preserving the old helper name. */
export async function writeArchive(project: unknown, assets?: AssetMap): Promise<Uint8Array> {
  return packProject(project, assets);
}
