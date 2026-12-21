/**
 * Block-to-source maps.
 *
 * The compiler records the source file, line and column of every block it
 * emits. Test and run sessions use the map to turn a VM block id (from a
 * thread stack) into a source position, so runtime errors can point at project
 * code instead of only the test or run entry.
 */
import type { SourceLocation } from './types.js';

export interface SourceMapBlock {
  /** Target (stage or sprite) that owns the block. */
  target: string;
  file: string;
  line: number;
  column: number;
}

export interface SourceMap {
  version: 1;
  blocks: Record<string, SourceMapBlock>;
}

export interface LocatedBlock extends SourceLocation {
  blockId: string;
  target: string;
  file: string;
  line: number;
  column: number;
}

/** Create an empty source map. */
export function createSourceMap(): SourceMap {
  return { version: 1, blocks: {} };
}

/** Record one block's source location when the location is usable. */
export function recordBlockLocation(
  map: SourceMap,
  blockId: string,
  target: string,
  loc: SourceLocation | null | undefined,
): void {
  if (!loc || !loc.file || loc.line == null) return;
  map.blocks[blockId] = {
    target: String(target ?? ''),
    file: String(loc.file),
    line: Number(loc.line),
    column: Number(loc.column ?? 1),
  };
}

/** Validate and copy a plain source map value (for serialization boundaries). */
export function normalizeSourceMap(value: unknown): SourceMap | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, any>;
  if (!raw.blocks || typeof raw.blocks !== 'object') return null;
  const blocks: Record<string, SourceMapBlock> = {};
  for (const [blockId, entry] of Object.entries(raw.blocks)) {
    if (!entry || typeof entry !== 'object') continue;
    const block = entry as Record<string, any>;
    if (typeof block.file !== 'string' || !Number.isFinite(Number(block.line))) continue;
    blocks[blockId] = {
      target: String(block.target ?? ''),
      file: block.file,
      line: Number(block.line),
      column: Number.isFinite(Number(block.column)) ? Number(block.column) : 1,
    };
  }
  return { version: 1, blocks };
}

/** Find one block's source location. */
export function locateBlock(
  map: SourceMap | null | undefined,
  blockId: unknown,
  targetName?: string | null,
): LocatedBlock | null {
  if (!map || typeof blockId !== 'string') return null;
  const entry = map.blocks[blockId];
  if (!entry) return null;
  if (targetName && entry.target && entry.target !== targetName) return null;
  return {
    blockId,
    target: entry.target,
    file: entry.file,
    line: entry.line,
    column: entry.column,
  };
}

/** Candidate block ids from the VM's active thread stacks, innermost first. */
export function runtimeBlockIds(runtime: any): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string' || value === '' || seen.has(value)) return;
    seen.add(value);
    ids.push(value);
  };
  const threads = runtime?.threads;
  if (!Array.isArray(threads)) return ids;
  for (let index = threads.length - 1; index >= 0; index--) {
    const thread = threads[index];
    if (!thread || thread.isKilled) continue;
    try {
      if (typeof thread.peekStack === 'function') add(thread.peekStack());
    } catch {
      // Ignore a thread whose stack cannot be read.
    }
    if (Array.isArray(thread.stack)) {
      for (let depth = thread.stack.length - 1; depth >= 0; depth--) add(thread.stack[depth]);
    }
    if (typeof thread.topBlock === 'string') add(thread.topBlock);
  }
  return ids;
}

/** Map the VM's current position to a source location when possible. */
export function locateRuntimeError(map: SourceMap | null | undefined, runtime: any): LocatedBlock | null {
  if (!map) return null;
  for (const blockId of runtimeBlockIds(runtime)) {
    const located = locateBlock(map, blockId);
    if (located) return located;
  }
  return null;
}

/** `file:line:column` text for a source location, or an empty string. */
export function formatSourceLocation(loc: SourceLocation | null | undefined): string {
  if (!loc || !loc.file) return '';
  return loc.line != null ? `${loc.file}:${loc.line}:${loc.column ?? 1}` : String(loc.file);
}
