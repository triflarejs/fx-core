/**
 * Semantic project comparison and three-way merge.
 *
 * Inputs can be plain project JSON, packed `.pmp`/`.sb3` bytes, or an unpacked
 * archive map. Blocks and variables are compared by their Scratch ids, while
 * costumes and sounds are compared by name. `mergeProjects(base, left, right)`
 * merges independent edits and reports every conflict it resolves.
 */
import { unpackProject } from './archive.js';
import { parseExtendedJson } from './extended-json.js';
import type { ProjectJson } from './types.js';

export type ProjectLike = ProjectJson | Uint8Array | Map<string, Uint8Array>;

export interface DiffProjectOptions {
  /** Ignore block/target x and y positions and block comment positions. */
  ignoreLayout?: boolean;
  /** Ignore workspace comments and block comment links. */
  ignoreComments?: boolean;
  /** Ignore monitors. */
  ignoreMonitors?: boolean;
  /** Ignore project meta. */
  ignoreMeta?: boolean;
}

export interface BlockDiff {
  id: string;
  opcode: string;
  before: any;
  after: any;
}

export interface EntryDiff {
  id: string;
  name: string;
  before: any;
  after: any;
}

export interface TargetDiff {
  name: string;
  isStage: boolean;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  properties: Array<{ key: string; before: any; after: any }>;
  blocks: {
    added: string[];
    removed: string[];
    changed: BlockDiff[];
  };
  variables: {
    added: string[];
    removed: string[];
    changed: EntryDiff[];
  };
  lists: {
    added: string[];
    removed: string[];
    changed: EntryDiff[];
  };
  broadcasts: {
    added: string[];
    removed: string[];
    changed: EntryDiff[];
  };
  costumes: {
    added: string[];
    removed: string[];
    changed: Array<{ name: string; before: any; after: any }>;
  };
  sounds: {
    added: string[];
    removed: string[];
    changed: Array<{ name: string; before: any; after: any }>;
  };
  comments: {
    added: string[];
    removed: string[];
    changed: string[];
  };
}

export interface ProjectDiff {
  equal: boolean;
  targets: TargetDiff[];
  extensions: { added: string[]; removed: string[] };
  monitors: { added: any[]; removed: any[] };
  meta: { changed: boolean; before: any; after: any };
  summary: string[];
}

export interface MergeConflict {
  path: string;
  base: any;
  left: any;
  right: any;
  resolved: 'left' | 'right';
}

export interface MergeProjectsOptions {
  /** Which side wins when both sides changed the same value. Default "left". */
  prefer?: 'left' | 'right';
}

export interface MergeProjectsResult {
  project: ProjectJson;
  conflicts: MergeConflict[];
  /** True when the merged project differs from the left input. */
  changed: boolean;
}

const MISSING: unique symbol = Symbol('missing');
type Maybe<T> = T | typeof MISSING;

function clone<T>(value: T): T {
  if (value === MISSING) return value;
  if (value == null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`);
  return `{${entries.join(',')}}`;
}

function equalValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  return stableStringify(left) === stableStringify(right);
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

async function loadProject(input: ProjectLike): Promise<ProjectJson> {
  if (input instanceof Uint8Array) {
    const files = await unpackProject(input);
    const bytes = files.get('project.json');
    if (!bytes) throw new Error('Not a Scratch project archive: missing project.json');
    return parseExtendedJson(new TextDecoder().decode(bytes)) as ProjectJson;
  }
  if (input instanceof Map) {
    const bytes = input.get('project.json');
    if (!bytes) throw new Error('Project file map has no project.json entry');
    return parseExtendedJson(new TextDecoder().decode(bytes)) as ProjectJson;
  }
  if (isPlainObject(input) && Array.isArray(input.targets)) return input as ProjectJson;
  throw new TypeError('Expected project JSON, archive bytes or a file map');
}

function targetKey(target: any): string {
  return target?.isStage ? '\u0000stage' : String(target?.name ?? '');
}

function targetName(target: any): string {
  return target?.isStage ? 'Stage' : String(target?.name ?? '');
}

function normalizeBlock(block: Record<string, any>, options: DiffProjectOptions) {
  const copy = clone(block);
  if (options.ignoreLayout) {
    delete copy.x;
    delete copy.y;
  }
  if (options.ignoreComments) delete copy.comment;
  return copy;
}

function normalizeTarget(target: any, options: DiffProjectOptions): Record<string, any> {
  const copy: Record<string, any> = {};
  for (const key of ['blocks', 'comments', 'variables', 'lists', 'broadcasts', 'costumes', 'sounds'])
    if (target[key] !== undefined) copy[key] = target[key];
  for (const [key, value] of Object.entries(target)) {
    if (['blocks', 'comments', 'variables', 'lists', 'broadcasts', 'costumes', 'sounds'].includes(key)) continue;
    if (options.ignoreLayout && (key === 'x' || key === 'y' || key === 'layerOrder')) continue;
    copy[key] = value;
  }
  return copy;
}

function normalizeVariableEntry(id: string, value: any) {
  if (Array.isArray(value)) return { id, name: String(value[0] ?? ''), value: value[1] };
  if (isPlainObject(value))
    return {
      id: String(value.id ?? id),
      name: String(value.name ?? ''),
      value: value.value,
    };
  return { id, name: '', value };
}

function variableMap(raw: any): Map<string, { name: string; value: any }> {
  const map = new Map<string, { name: string; value: any }>();
  if (!isPlainObject(raw)) return map;
  for (const [id, value] of Object.entries(raw)) {
    const entry = normalizeVariableEntry(id, value);
    map.set(id, { name: entry.name, value: entry.value });
  }
  return map;
}

function broadcastMap(raw: any): Map<string, string> {
  const map = new Map<string, string>();
  if (!isPlainObject(raw)) return map;
  for (const [id, value] of Object.entries(raw)) {
    const name = Array.isArray(value)
      ? String(value[0] ?? '')
      : isPlainObject(value)
        ? String(value.name ?? '')
        : String(value ?? '');
    map.set(id, name);
  }
  return map;
}

function keyedMap(raw: any, keyName: 'name' | 'md5ext'): Map<string, any> {
  const map = new Map<string, any>();
  if (!Array.isArray(raw)) return map;
  raw.forEach((item, index) => {
    const key = String(item?.[keyName] ?? item?.name ?? `#${index}`);
    map.set(key, item);
  });
  return map;
}

function diffVariables(leftRaw: any, rightRaw: any): { added: string[]; removed: string[]; changed: EntryDiff[] } {
  const left = variableMap(leftRaw);
  const right = variableMap(rightRaw);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: EntryDiff[] = [];
  for (const [id, l] of left) {
    const r = right.get(id);
    if (!r) {
      removed.push(l.name || id);
      continue;
    }
    if (!equalValue(l, r)) changed.push({ id, name: r.name || id, before: l, after: r });
  }
  for (const [id, r] of right) if (!left.has(id)) added.push(r.name || id);
  added.sort();
  removed.sort();
  changed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { added, removed, changed };
}

function diffBroadcasts(leftRaw: any, rightRaw: any): { added: string[]; removed: string[]; changed: EntryDiff[] } {
  const left = broadcastMap(leftRaw);
  const right = broadcastMap(rightRaw);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: EntryDiff[] = [];
  for (const [id, l] of left) {
    const r = right.get(id);
    if (r === undefined) {
      removed.push(l || id);
      continue;
    }
    if (l !== r) changed.push({ id, name: r || id, before: l, after: r });
  }
  for (const [id, r] of right) if (!left.has(id)) added.push(r || id);
  added.sort();
  removed.sort();
  changed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { added, removed, changed };
}

function diffKeyedArray(
  leftRaw: any,
  rightRaw: any,
  keyName: 'name' | 'md5ext',
): {
  added: string[];
  removed: string[];
  changed: Array<{ name: string; before: any; after: any }>;
} {
  const left = keyedMap(leftRaw, keyName);
  const right = keyedMap(rightRaw, keyName);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: Array<{ name: string; before: any; after: any }> = [];
  for (const [name, l] of left) {
    const r = right.get(name);
    if (!r) {
      removed.push(name);
      continue;
    }
    if (!equalValue(l, r)) changed.push({ name, before: l, after: r });
  }
  for (const name of right.keys()) if (!left.has(name)) added.push(name);
  added.sort();
  removed.sort();
  changed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { added, removed, changed };
}

function diffTarget(leftTarget: any, rightTarget: any, options: DiffProjectOptions): TargetDiff {
  const left = normalizeTarget(leftTarget, options);
  const right = normalizeTarget(rightTarget, options);
  const properties: Array<{ key: string; before: any; after: any }> = [];
  const contextKeys = [
    'name',
    'isStage',
    'blocks',
    'comments',
    'variables',
    'lists',
    'broadcasts',
    'costumes',
    'sounds',
  ];
  const keys = new Set([
    ...Object.keys(left).filter((key) => !contextKeys.includes(key)),
    ...Object.keys(right).filter((key) => !contextKeys.includes(key)),
  ]);
  for (const key of [...keys].sort()) {
    if (!equalValue(left[key], right[key])) properties.push({ key, before: left[key], after: right[key] });
  }

  const leftBlocks = isPlainObject(left.blocks) ? left.blocks : {};
  const rightBlocks = isPlainObject(right.blocks) ? right.blocks : {};
  const addedBlocks: string[] = [];
  const removedBlocks: string[] = [];
  const changedBlocks: BlockDiff[] = [];
  for (const [id, block] of Object.entries(leftBlocks)) {
    const other = rightBlocks[id];
    if (!other) {
      removedBlocks.push(id);
      continue;
    }
    if (!equalValue(normalizeBlock(block, options), normalizeBlock(other, options))) {
      changedBlocks.push({
        id,
        opcode: String(other?.opcode ?? block?.opcode ?? ''),
        before: block,
        after: other,
      });
    }
  }
  for (const id of Object.keys(rightBlocks)) if (!leftBlocks[id]) addedBlocks.push(id);
  addedBlocks.sort();
  removedBlocks.sort();
  changedBlocks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const leftComments = isPlainObject(left.comments) ? left.comments : {};
  const rightComments = isPlainObject(right.comments) ? right.comments : {};
  const comments = {
    added: [] as string[],
    removed: [] as string[],
    changed: [] as string[],
  };
  if (!options.ignoreComments) {
    for (const [id, comment] of Object.entries(leftComments)) {
      const other = rightComments[id];
      if (!other) comments.removed.push(id);
      else if (!equalValue(comment, other)) comments.changed.push(id);
    }
    for (const id of Object.keys(rightComments)) if (!leftComments[id]) comments.added.push(id);
    comments.added.sort();
    comments.removed.sort();
    comments.changed.sort();
  }

  const diff = {
    name: targetName(rightTarget),
    isStage: Boolean(rightTarget.isStage),
    properties,
    blocks: {
      added: addedBlocks,
      removed: removedBlocks,
      changed: changedBlocks,
    },
    variables: diffVariables(left.variables, right.variables),
    lists: diffVariables(left.lists, right.lists),
    broadcasts: diffBroadcasts(left.broadcasts, right.broadcasts),
    costumes: diffKeyedArray(left.costumes, right.costumes, 'name'),
    sounds: diffKeyedArray(left.sounds, right.sounds, 'name'),
    comments,
  };
  const changed =
    properties.length > 0 ||
    diff.blocks.added.length > 0 ||
    diff.blocks.removed.length > 0 ||
    diff.blocks.changed.length > 0 ||
    diff.variables.added.length > 0 ||
    diff.variables.removed.length > 0 ||
    diff.variables.changed.length > 0 ||
    diff.lists.added.length > 0 ||
    diff.lists.removed.length > 0 ||
    diff.lists.changed.length > 0 ||
    diff.broadcasts.added.length > 0 ||
    diff.broadcasts.removed.length > 0 ||
    diff.broadcasts.changed.length > 0 ||
    diff.costumes.added.length > 0 ||
    diff.costumes.removed.length > 0 ||
    diff.costumes.changed.length > 0 ||
    diff.sounds.added.length > 0 ||
    diff.sounds.removed.length > 0 ||
    diff.sounds.changed.length > 0 ||
    diff.comments.added.length > 0 ||
    diff.comments.removed.length > 0 ||
    diff.comments.changed.length > 0;
  return {
    ...diff,
    status: changed ? 'changed' : 'unchanged',
  };
}

function diffMonitorList(left: any[], right: any[]) {
  const leftKeys = new Map<string, any>();
  for (const item of left) leftKeys.set(stableStringify(item), item);
  const rightKeys = new Map<string, any>();
  for (const item of right) rightKeys.set(stableStringify(item), item);
  return {
    added: [...rightKeys.entries()].filter(([key]) => !leftKeys.has(key)).map(([, value]) => value),
    removed: [...leftKeys.entries()].filter(([key]) => !rightKeys.has(key)).map(([, value]) => value),
  };
}

/** Compare two projects semantically. */
export async function diffProjects(
  leftInput: ProjectLike,
  rightInput: ProjectLike,
  options: DiffProjectOptions = {},
): Promise<ProjectDiff> {
  const left = await loadProject(leftInput);
  const right = await loadProject(rightInput);
  const summary: string[] = [];

  const leftTargets = new Map<string, any>();
  for (const target of left.targets ?? []) leftTargets.set(targetKey(target), target);
  const rightTargets = new Map<string, any>();
  for (const target of right.targets ?? []) rightTargets.set(targetKey(target), target);

  const orderedKeys = [...leftTargets.keys(), ...[...rightTargets.keys()].filter((key) => !leftTargets.has(key))];
  const targets: TargetDiff[] = [];
  for (const key of orderedKeys) {
    const l = leftTargets.get(key);
    const r = rightTargets.get(key);
    if (!l && r) {
      const diff = diffTarget(
        {
          blocks: {},
          comments: {},
          variables: {},
          lists: {},
          broadcasts: {},
          costumes: [],
          sounds: [],
        },
        r,
        options,
      );
      targets.push({
        ...diff,
        name: targetName(r),
        isStage: Boolean(r.isStage),
        status: 'added',
      });
      summary.push(`target added: ${targetName(r)}`);
      continue;
    }
    if (l && !r) {
      const diff = diffTarget(
        l,
        {
          blocks: {},
          comments: {},
          variables: {},
          lists: {},
          broadcasts: {},
          costumes: [],
          sounds: [],
        },
        options,
      );
      targets.push({
        ...diff,
        name: targetName(l),
        isStage: Boolean(l.isStage),
        status: 'removed',
      });
      summary.push(`target removed: ${targetName(l)}`);
      continue;
    }
    if (!l || !r) continue;
    const diff = diffTarget(l, r, options);
    targets.push(diff);
    if (diff.status === 'changed') {
      const parts: string[] = [];
      if (diff.blocks.added.length) parts.push(`+${diff.blocks.added.length} blocks`);
      if (diff.blocks.removed.length) parts.push(`-${diff.blocks.removed.length} blocks`);
      if (diff.blocks.changed.length) parts.push(`~${diff.blocks.changed.length} blocks`);
      if (diff.variables.added.length || diff.variables.removed.length || diff.variables.changed.length)
        parts.push('variables');
      if (diff.lists.added.length || diff.lists.removed.length || diff.lists.changed.length) parts.push('lists');
      if (diff.broadcasts.added.length || diff.broadcasts.removed.length || diff.broadcasts.changed.length)
        parts.push('broadcasts');
      if (diff.costumes.added.length || diff.costumes.removed.length || diff.costumes.changed.length)
        parts.push('costumes');
      if (diff.sounds.added.length || diff.sounds.removed.length || diff.sounds.changed.length) parts.push('sounds');
      if (diff.properties.length) parts.push('properties');
      if (diff.comments.added.length || diff.comments.removed.length || diff.comments.changed.length)
        parts.push('comments');
      summary.push(`target changed: ${diff.name} (${parts.join(', ')})`);
    }
  }

  const leftExtensions = new Set((left.extensions ?? []).map(String));
  const rightExtensions = new Set((right.extensions ?? []).map(String));
  const extensions = {
    added: [...rightExtensions].filter((id) => !leftExtensions.has(id)).sort(),
    removed: [...leftExtensions].filter((id) => !rightExtensions.has(id)).sort(),
  };
  if (extensions.added.length) summary.push(`extensions added: ${extensions.added.join(', ')}`);
  if (extensions.removed.length) summary.push(`extensions removed: ${extensions.removed.join(', ')}`);

  const monitors = options.ignoreMonitors
    ? { added: [], removed: [] }
    : diffMonitorList(left.monitors ?? [], right.monitors ?? []);
  if (monitors.added.length) summary.push(`monitors added: ${monitors.added.length}`);
  if (monitors.removed.length) summary.push(`monitors removed: ${monitors.removed.length}`);

  const metaChanged = options.ignoreMeta ? false : !equalValue(left.meta, right.meta);
  if (metaChanged) summary.push('meta changed');

  return {
    equal: summary.length === 0,
    targets,
    extensions,
    monitors,
    meta: {
      changed: metaChanged,
      before: left.meta,
      after: right.meta,
    },
    summary,
  };
}

/* ---------------------------------------------------------------- merging */

interface MergeContext {
  conflicts: MergeConflict[];
  prefer: 'left' | 'right';
}

function recordConflict(context: MergeContext, path: string, base: any, left: any, right: any): Maybe<any> {
  const side = context.prefer;
  context.conflicts.push({
    path,
    base: base === MISSING ? null : clone(base),
    left: left === MISSING ? null : clone(left),
    right: right === MISSING ? null : clone(right),
    resolved: side,
  });
  return side === 'left' ? left : right;
}

function mergeKeyedObject(
  base: Maybe<Record<string, any>>,
  left: Maybe<Record<string, any>>,
  right: Maybe<Record<string, any>>,
  path: string,
  context: MergeContext,
): Maybe<Record<string, any>> {
  const baseObj = base === MISSING ? {} : base;
  const leftObj = left === MISSING ? {} : left;
  const rightObj = right === MISSING ? {} : right;
  if (!isPlainObject(baseObj) || !isPlainObject(leftObj) || !isPlainObject(rightObj))
    return mergeValue(base, left, right, path, context);
  const keys = new Set([...Object.keys(baseObj), ...Object.keys(leftObj), ...Object.keys(rightObj)]);
  const result: Record<string, any> = {};
  for (const key of [...keys].sort()) {
    const b = Object.hasOwn(baseObj, key) ? baseObj[key] : MISSING;
    const l = Object.hasOwn(leftObj, key) ? leftObj[key] : MISSING;
    const r = Object.hasOwn(rightObj, key) ? rightObj[key] : MISSING;
    const merged = mergeValue(b, l, r, `${path}.${key}`, context);
    if (merged !== MISSING) result[key] = merged;
  }
  if (
    base === MISSING &&
    Object.keys(result).length === 0 &&
    left !== MISSING &&
    Object.keys(left as object).length === 0 &&
    right !== MISSING &&
    Object.keys(right as object).length === 0
  )
    return {};
  return result;
}

function mergeKeyedArray(base: any, left: any, right: any, path: string, context: MergeContext): any {
  if (equalValue(left, right)) return clone(left);
  if (equalValue(left, base)) return clone(right);
  if (equalValue(right, base)) return clone(left);
  if (!Array.isArray(base) || !Array.isArray(left) || !Array.isArray(right))
    return recordConflict(context, path, base, left, right);
  const keyOf = (item: any, index: number) => {
    if (item && typeof item === 'object') {
      if (item.name != null) return `name:${String(item.name)}`;
      if (item.id != null) return `id:${String(item.id)}`;
    }
    return `#${index}:${stableStringify(item)}`;
  };
  const toMap = (list: any[]) => {
    const map = new Map<string, any>();
    list.forEach((item, index) => map.set(keyOf(item, index), item));
    return map;
  };
  const baseMap = toMap(base);
  const leftMap = toMap(left);
  const rightMap = toMap(right);
  const keys = new Set([...leftMap.keys(), ...rightMap.keys()]);
  const merged = new Map<string, any>();
  for (const key of keys) {
    const b = baseMap.has(key) ? baseMap.get(key) : MISSING;
    const l = leftMap.has(key) ? leftMap.get(key) : MISSING;
    const r = rightMap.has(key) ? rightMap.get(key) : MISSING;
    let value: Maybe<any>;
    if (equalValue(l, r)) value = l;
    else if (equalValue(l, b)) value = r;
    else if (equalValue(r, b)) value = l;
    else if (l === MISSING || r === MISSING) {
      if (b === MISSING) value = l === MISSING ? r : l;
      else value = recordConflict(context, `${path}[${key}]`, b, l, r);
    } else value = mergeValue(b, l, r, `${path}[${key}]`, context);
    if (value !== MISSING) merged.set(key, value);
  }
  // Keep left order, then append right-only items in right order.
  const ordered: any[] = [];
  const emitted = new Set<string>();
  for (const [key] of leftMap) {
    if (merged.has(key) && !emitted.has(key)) {
      ordered.push(merged.get(key));
      emitted.add(key);
    }
  }
  for (const [key] of rightMap) {
    if (merged.has(key) && !emitted.has(key)) {
      ordered.push(merged.get(key));
      emitted.add(key);
    }
  }
  for (const [key, value] of merged) {
    if (!emitted.has(key)) ordered.push(value);
  }
  return ordered;
}

function mergeSet(base: any[], left: any[], right: any[]): any[] {
  const baseKeys = new Set(base.map((item) => stableStringify(item)));
  const leftKeys = new Map(left.map((item) => [stableStringify(item), item]));
  const rightKeys = new Map(right.map((item) => [stableStringify(item), item]));
  const keys = new Set([...leftKeys.keys(), ...rightKeys.keys()]);
  const result: any[] = [];
  for (const key of keys) {
    const inBase = baseKeys.has(key);
    const inLeft = leftKeys.has(key);
    const inRight = rightKeys.has(key);
    if (inLeft && inRight) result.push(clone(leftKeys.get(key)));
    else if (inLeft) {
      if (!inBase) result.push(clone(leftKeys.get(key)));
    } else if (inRight) {
      if (!inBase) result.push(clone(rightKeys.get(key)));
    }
  }
  return result;
}

function mergeValue(
  base: Maybe<any>,
  left: Maybe<any>,
  right: Maybe<any>,
  path: string,
  context: MergeContext,
): Maybe<any> {
  if (equalValue(left, right)) return clone(left);
  if (equalValue(left, base)) return clone(right);
  if (equalValue(right, base)) return clone(left);
  if (left === MISSING || right === MISSING) {
    if (base === MISSING) return clone(left === MISSING ? right : left);
    return recordConflict(context, path, base, left, right);
  }
  if (isPlainObject(base) && isPlainObject(left) && isPlainObject(right))
    return mergeKeyedObject(base, left, right, path, context);
  return recordConflict(context, path, base, left, right);
}

function mergeTarget(base: any, left: any, right: any, path: string, context: MergeContext): any {
  if (equalValue(left, right)) return clone(left);
  if (equalValue(left, base)) return clone(right);
  if (equalValue(right, base)) return clone(left);
  if (!isPlainObject(base) || !isPlainObject(left) || !isPlainObject(right)) {
    const resolved = recordConflict(context, path, base, left, right);
    return clone(resolved);
  }
  const result: Record<string, any> = {};
  const special = ['blocks', 'variables', 'lists', 'broadcasts', 'comments', 'costumes', 'sounds'];
  const keys = new Set([...Object.keys(base), ...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    const b = Object.hasOwn(base, key) ? base[key] : MISSING;
    const l = Object.hasOwn(left, key) ? left[key] : MISSING;
    const r = Object.hasOwn(right, key) ? right[key] : MISSING;
    let merged: Maybe<any>;
    if (key === 'costumes' || key === 'sounds')
      merged = mergeKeyedArray(
        b === MISSING ? [] : b,
        l === MISSING ? [] : l,
        r === MISSING ? [] : r,
        `${path}.${key}`,
        context,
      );
    else if (
      special.includes(key) &&
      b !== MISSING &&
      isPlainObject(b) &&
      (l === MISSING || isPlainObject(l)) &&
      (r === MISSING || isPlainObject(r))
    )
      merged = mergeKeyedObject(b, l, r, `${path}.${key}`, context);
    else merged = mergeValue(b, l, r, `${path}.${key}`, context);
    if (merged !== MISSING) result[key] = merged;
  }
  return result;
}

function mergeTargets(base: any[], left: any[], right: any[], context: MergeContext): any[] {
  const toMap = (targets: any[]) => {
    const map = new Map<string, any>();
    for (const target of targets) map.set(targetKey(target), target);
    return map;
  };
  const baseMap = toMap(base);
  const leftMap = toMap(left);
  const rightMap = toMap(right);
  const keys = new Set([...leftMap.keys(), ...rightMap.keys()]);
  const merged = new Map<string, any>();
  for (const key of keys) {
    const b = baseMap.has(key) ? baseMap.get(key) : MISSING;
    const l = leftMap.has(key) ? leftMap.get(key) : MISSING;
    const r = rightMap.has(key) ? rightMap.get(key) : MISSING;
    let value: Maybe<any>;
    if (equalValue(l, r)) value = l;
    else if (equalValue(l, b)) value = r;
    else if (equalValue(r, b)) value = l;
    else if (l === MISSING || r === MISSING) {
      if (b === MISSING) value = l === MISSING ? r : l;
      else value = recordConflict(context, `targets[${targetName(l === MISSING ? r : l)}]`, b, l, r);
    } else value = mergeTarget(b, l, r, `targets[${targetName(l)}]`, context);
    if (value !== MISSING) merged.set(key, value);
  }
  const ordered: any[] = [];
  const emitted = new Set<string>();
  for (const target of left) {
    const key = targetKey(target);
    if (merged.has(key) && !emitted.has(key)) {
      ordered.push(merged.get(key));
      emitted.add(key);
    }
  }
  for (const target of right) {
    const key = targetKey(target);
    if (merged.has(key) && !emitted.has(key)) {
      ordered.push(merged.get(key));
      emitted.add(key);
    }
  }
  for (const [key, value] of merged) if (!emitted.has(key)) ordered.push(value);
  return ordered;
}

/**
 * Three-way merge of two edited project JSON values.
 * Conflicts are resolved with `options.prefer` (default `"left"`) and listed in
 * the result.
 */
export async function mergeProjects(
  baseInput: ProjectLike,
  leftInput: ProjectLike,
  rightInput: ProjectLike,
  options: MergeProjectsOptions = {},
): Promise<MergeProjectsResult> {
  const base = await loadProject(baseInput);
  const left = await loadProject(leftInput);
  const right = await loadProject(rightInput);
  const context: MergeContext = {
    conflicts: [],
    prefer: options.prefer === 'right' ? 'right' : 'left',
  };
  const result: Record<string, any> = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    const b = Object.hasOwn(base, key) ? (base as any)[key] : MISSING;
    const l = Object.hasOwn(left, key) ? (left as any)[key] : MISSING;
    const r = Object.hasOwn(right, key) ? (right as any)[key] : MISSING;
    let merged: Maybe<any>;
    if (key === 'targets' && Array.isArray(b) && Array.isArray(l) && Array.isArray(r))
      merged = mergeTargets(b, l, r, context);
    else if (key === 'extensions' && Array.isArray(b) && Array.isArray(l) && Array.isArray(r))
      merged = mergeSet(b, l, r);
    else if (key === 'monitors' && Array.isArray(b) && Array.isArray(l) && Array.isArray(r))
      merged = mergeKeyedArray(b, l, r, 'monitors', context);
    else if (key === 'meta') merged = mergeValue(b, l, r, 'meta', context);
    else merged = mergeValue(b, l, r, key, context);
    if (merged !== MISSING) result[key] = merged;
  }
  const project = result as ProjectJson;
  return {
    project,
    conflicts: context.conflicts,
    changed: !equalValue(project, left),
  };
}
