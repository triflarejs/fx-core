/**
 * Minimal ZIP reader/writer for Scratch 3 project archives (both `.sb3` and
 * PenguinMod's `.pmp`, which share the same format) plus asset helpers.
 *
 * The Scratch 3 project format is a ZIP archive containing `project.json`
 * alongside content-addressed asset files named `<md5>.<ext>`.
 *
 * Everything here is web-safe: MD5 is implemented below and binary data is plain
 * `Uint8Array` (no `Buffer`, no Node built-ins).
 */
const decoder = new TextDecoder();

// --------------------------------------------------------------------- crc32

let CRC_TABLE: Uint32Array | null = null;
function crcTable(): Uint32Array {
  if (CRC_TABLE) return CRC_TABLE;
  CRC_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    CRC_TABLE[n] = c >>> 0;
  }
  return CRC_TABLE;
}

export function crc32(buf: Uint8Array): number {
  const table = crcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (table[(crc ^ buf[i]) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ----------------------------------------------------------------------- md5

// Per-round left-rotation amounts, from RFC 1321.
const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4,
  11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

// K[i] = floor(abs(sin(i + 1)) * 2^32), taken from the spec's sine table.
const MD5_K = (() => {
  const table = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }
  return table;
})();

/**
 * MD5 digest as lowercase hex.
 *
 * Scratch asset file names are the MD5 of their contents, so this cannot be
 * swapped for SHA-256. Web Crypto has no MD5, hence the local implementation.
 */
export function md5hex(buf: Uint8Array): string {
  const length = buf.length;
  // Pad to a multiple of 64 bytes with room for the 0x80 marker and 64-bit
  // bit length.
  const total = (((length + 8) >> 6) + 1) * 64;
  const padded = new Uint8Array(total);
  padded.set(buf);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  const bits = length * 8;
  view.setUint32(total - 8, bits >>> 0, true);
  view.setUint32(total - 4, Math.floor(bits / 0x100000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const words = new Uint32Array(16);

  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i++) {
      words[i] = view.getUint32(offset + i * 4, true);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + (MD5_K[i] as number) + (words[g] as number)) | 0;
      const shift = MD5_SHIFTS[i] as number;
      const rotated = (sum << shift) | (sum >>> (32 - shift));
      a = d;
      d = c;
      c = b;
      b = (b + rotated) | 0;
    }

    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }

  const digest = new Uint8Array(16);
  const out = new DataView(digest.buffer);
  out.setUint32(0, a0, true);
  out.setUint32(4, b0, true);
  out.setUint32(8, c0, true);
  out.setUint32(12, d0, true);
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

// -------------------------------------------------------------------- assets

const EXT_FORMAT: Record<string, string> = {
  svg: 'svg',
  png: 'png',
  jpg: 'jpg',
  jpeg: 'jpg',
  gif: 'gif',
  bmp: 'bmp',
  wav: 'wav',
  mp3: 'mp3',
  ogg: 'ogg',
};

/** The Scratch dataFormat for a path/URL. */
export function extensionOf(filePath: string): string {
  const clean = String(filePath).split(/[?#]/)[0] ?? '';
  const match = /\.([a-z0-9]+)$/i.exec(clean);
  return match ? (match[1] as string).toLowerCase() : '';
}

/** Read the pixel dimensions of an image buffer (SVG, PNG, JPG or GIF). */
export function imageSize(buffer: Uint8Array, format: string): { width: number; height: number } {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  try {
    if (format === 'png' && buffer.length >= 24 && view.getUint32(0) === 0x89504e47) {
      return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    if (format === 'gif' && buffer.length >= 10) {
      return {
        width: view.getUint16(6, true),
        height: view.getUint16(8, true),
      };
    }
    if (format === 'jpg') {
      let i = 2;
      while (i < buffer.length) {
        if (buffer[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = buffer[i + 1] as number;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return {
            height: view.getUint16(i + 5),
            width: view.getUint16(i + 7),
          };
        }
        i += 2 + view.getUint16(i + 2);
      }
    }
    if (format === 'svg') {
      const text = decoder.decode(buffer);
      const w = /<svg[^>]*\bwidth\s*=\s*["']([\d.]+)([^"']*)["']/i.exec(text);
      const h = /<svg[^>]*\bheight\s*=\s*["']([\d.]+)([^"']*)["']/i.exec(text);
      if (w && h && !(w[2] as string).includes('%') && !(h[2] as string).includes('%'))
        return { width: Number(w[1]), height: Number(h[1]) };
      const vb = /viewBox\s*=\s*["']([^"']+)["']/i.exec(text);
      if (vb) {
        const nums = (vb[1] as string)
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
          return { width: nums[2] as number, height: nums[3] as number };
        }
      }
    }
  } catch {
    /* fall through to zero dimensions */
  }
  return { width: 0, height: 0 };
}

/** Parse a WAV file header to recover rate + sample count. */
export function wavInfo(buffer: Uint8Array): {
  rate: number;
  sampleCount: number;
} {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const ascii = (start: number, end: number) => decoder.decode(buffer.subarray(start, end));
  try {
    if (buffer.length >= 44 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') {
      let fmt: { rate: number; bits: number; channels: number } | null = null;
      // Locate the format and data chunks, skipping unknown chunks and padding.
      let i = 12;
      while (i + 8 <= buffer.length) {
        const id = ascii(i, i + 4);
        const size = view.getUint32(i + 4, true);
        if (id === 'fmt ' && size >= 16) {
          fmt = {
            rate: view.getUint32(i + 12, true),
            bits: view.getUint16(i + 22, true),
            channels: view.getUint16(i + 10, true),
          };
        }
        if (id === 'data' && fmt) {
          const bytesPerSample = Math.max(1, (fmt.bits / 8) * fmt.channels);
          return {
            rate: fmt.rate,
            sampleCount: Math.floor(size / bytesPerSample),
          };
        }
        i += 8 + size + (size % 2);
      }
      return { rate: fmt?.rate ?? 48000, sampleCount: 0 };
    }
  } catch {
    /* ignore */
  }
  return { rate: 48000, sampleCount: 0 };
}

/** Normalise a costume dataFormat used in project.json. */
export function detectFormat(filePath: string): string {
  return EXT_FORMAT[extensionOf(filePath)] || extensionOf(filePath) || 'png';
}
