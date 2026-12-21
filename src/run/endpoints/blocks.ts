/** Static endpoint block listing for review tools and host policy previews. */
import { CATALOG } from '../../catalog.js';

const ENDPOINT_BLOCK_RE = /^(http|net|fs|host)\./u;

const OPCODE_TO_BLOCK: Map<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [id, entry] of Object.entries(CATALOG)) {
    if (entry?.runOnly && typeof entry.opcode === 'string' && ENDPOINT_BLOCK_RE.test(id)) map.set(entry.opcode, id);
  }
  return map;
})();

/** Return the sorted endpoint block ids used by a compiled project. */
export function listEndpointBlocks(project: any): string[] {
  const root = project?.project ?? project;
  const found = new Set<string>();
  const visit = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node.opcode === 'string') {
      const block = OPCODE_TO_BLOCK.get(node.opcode);
      if (block) found.add(block);
    }
    for (const value of Object.values(node)) visit(value);
  };
  const targets = Array.isArray(root?.targets) ? root.targets : [];
  for (const target of targets) visit(target?.blocks);
  return [...found].sort();
}
