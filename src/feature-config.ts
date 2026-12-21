/**
 * Comment-preserving edits to optional feature settings in `fx.yaml`/`fx.yml` text.
 *
 * Parsing and re-dumping YAML loses comments and reformats the whole file, so
 * these helpers edit only `fx.features.<name>`, legacy `fx.<name>` keys and the
 * top-level `features:` mapping. Everything else stays byte for byte as
 * written. The functions are pure: they take text and return new text.
 */
import * as yaml from 'js-yaml';

type ConfigLine = string;

function splitLines(text: string): ConfigLine[] {
  return text.split(/(?<=\n)/);
}

function content(line: ConfigLine): string {
  return line.replace(/\r?\n$/, '');
}

function ending(line: ConfigLine): string {
  return /\r?\n$/.exec(line)?.[0] ?? '';
}

function eolOf(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function topLevel(lines: ConfigLine[], key: string): { index: number; rest: string } | null {
  const pattern = new RegExp(`^${key}[ \\t]*:[ \\t]*(.*)$`);
  for (let index = 0; index < lines.length; index++) {
    const match = pattern.exec(content(lines[index] as string));
    if (match) return { index, rest: match[1] as string };
  }
  return null;
}

function sectionEnd(lines: ConfigLine[], start: number): number {
  let end = start + 1;
  for (let index = start + 1; index < lines.length; index++) {
    const text = content(lines[index] as string);
    if (text.trim() === '') continue;
    if (!/^[ \t]/.test(text)) break;
    end = index + 1;
  }
  return end;
}

function childIndent(lines: ConfigLine[], start: number, end: number): string {
  const limit = Math.min(end, lines.length);
  // Comments can be indented differently from the entries they document, so
  // only real content decides where direct children start.
  for (let index = start + 1; index < limit; index++) {
    const text = content(lines[index] as string);
    if (text.trim() === '' || /^[ \t]*#/.test(text)) continue;
    const match = /^([ \t]+)\S/.exec(text);
    if (match) return match[1] as string;
  }
  return '  ';
}

/** Split `value # comment` at the first unquoted comment marker. */
function splitComment(rest: string): { value: string; comment: string } {
  let quote: string | null = null;
  for (let index = 0; index < rest.length; index++) {
    const char = rest[index];
    if (quote === '"') {
      if (char === '\\') index++;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'" && rest[index + 1] === "'") index++;
      else if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (index === 0 || /\s/.test(rest[index - 1] as string))) {
      return {
        value: rest.slice(0, index).trimEnd(),
        comment: rest.slice(index).trimEnd(),
      };
    }
  }
  return { value: rest.trimEnd(), comment: '' };
}

function parseValue(text: string): any {
  try {
    return yaml.load(text);
  } catch {
    return text;
  }
}

function quote(value: unknown): string {
  return JSON.stringify(String(value));
}

function insertAt(lines: ConfigLine[], index: number, added: string[], eol: string): void {
  if (index > 0 && !(lines[index - 1] as string).endsWith('\n')) lines[index - 1] = `${lines[index - 1]}${eol}`;
  lines.splice(index, 0, ...added);
}

function replaceRange(lines: ConfigLine[], start: number, end: number, added: string[]): void {
  lines.splice(start, end - start, ...added);
}

const SAFE_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** Quote a mapping key when YAML would otherwise parse it as non-text. */
function quoteKey(key: string): string {
  // YAML 1.1 treats bare yes/no/on/off/null as non-strings.
  return SAFE_KEY.test(key) && !/^(?:y|yes|n|no|on|off|null|true|false)$/i.test(key)
    ? key
    : JSON.stringify(String(key));
}

/** Locate a top-level mapping, accepting an inline flow mapping. */
function topLevelBounds(
  lines: ConfigLine[],
  key: string,
): {
  index: number;
  end: number;
  inline: string | null;
  comment: string;
} | null {
  const found = topLevel(lines, key);
  if (!found) return null;
  const { value: rest, comment } = splitComment(found.rest);
  if (rest !== '') {
    // A flow mapping can be expanded losslessly (comments on the line aside).
    if (rest.startsWith('{') && rest.endsWith('}')) {
      const mapping = parseValue(rest);
      if (mapping && typeof mapping === 'object' && !Array.isArray(mapping))
        return {
          index: found.index,
          end: found.index + 1,
          inline: rest,
          comment,
        };
    }
    throw new Error(`${key} must be a block mapping to edit it`);
  }
  return {
    index: found.index,
    end: sectionEnd(lines, found.index),
    inline: null,
    comment,
  };
}

interface EntrySpan {
  index: number;
  indent: string;
  key: string;
  rest: string;
  end: number;
}

/** Find direct child entries and their line ranges in a mapping. */
function mappingEntrySpans(lines: ConfigLine[], start: number, end: number): EntrySpan[] {
  const indent = childIndent(lines, start, end);
  const spans: Omit<EntrySpan, 'end'>[] = [];
  const limit = Math.min(end, lines.length);
  for (let index = start + 1; index < limit; index++) {
    const text = content(lines[index] as string);
    if (text.trim() === '' || /^[ \t]*#/.test(text)) continue;
    const outer = /^([ \t]+)(.*)$/.exec(text);
    if (!outer || outer[1] !== indent) continue;
    const match = /^(.+?)[ \t]*:[ \t]*(.*)$/.exec(outer[2] as string);
    if (!match) continue;
    let key: string | null;
    try {
      const parsed = yaml.load(`${match[1]}: null`) as any;
      key = parsed && typeof parsed === 'object' ? (Object.keys(parsed)[0] as string) : null;
    } catch {
      continue;
    }
    if (key == null) continue;
    spans.push({
      index,
      indent,
      key: String(key),
      rest: match[2] as string,
    });
  }
  const result: EntrySpan[] = spans.map((span) => ({ ...span, end: 0 }));
  for (let index = 0; index < result.length; index++) {
    (result[index] as EntrySpan).end = index + 1 < result.length ? (result[index + 1] as EntrySpan).index : end;
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function ensureValid(text: string): string {
  try {
    yaml.load(text);
  } catch (error) {
    throw new Error(`Refusing to write invalid YAML: ${(error as Error).message}`, { cause: error });
  }
  return text;
}

/** Read the raw `fx.features` mapping without normalising anything else. */
export function readFeatureSettings(configText: string): Record<string, any> {
  const raw = yaml.load(configText) ?? {};
  if (!isPlainObject(raw) || !isPlainObject(raw.fx)) return {};
  return isPlainObject(raw.fx.features) ? raw.fx.features : {};
}

/** Read one raw `fx.features.<name>` value. */
export function readFeatureSetting(configText: string, name: string): unknown {
  return readFeatureSettings(configText)[String(name)];
}

/** Read entries from the legacy top-level `features:` mapping. */
export function readTopLevelFeatureEntries(configText: string): Array<{ name: string; file: string | null }> {
  const raw = yaml.load(configText) ?? {};
  if (!isPlainObject(raw) || !isPlainObject(raw.features)) return [];
  return Object.entries(raw.features)
    .map(([name, value]) => ({
      name,
      file:
        typeof value === 'string' ? value : isPlainObject(value) && typeof value.file === 'string' ? value.file : null,
    }))
    .filter((entry) => entry.file);
}

/** Serialize one feature value as YAML lines at `indent`. */
function featureValueLines(name: string, value: unknown, indent: string, eol: string): string[] {
  const head = `${indent}${quoteKey(name)}:`;
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    const scalar = typeof value === 'string' ? quote(value) : String(value);
    return [`${head} ${scalar}${eol}`];
  }
  const dumped = yaml.dump(value, { lineWidth: -1, noRefs: true }).trimEnd().split('\n');
  return [`${head}${eol}`, ...dumped.map((line) => `${indent}  ${line}${eol}`)];
}

/** Replace an inline flow mapping on `prefix` with a block mapping. */
function expandFlowMapping(
  lines: ConfigLine[],
  index: number,
  indent: string,
  prefix: string,
  mapping: Record<string, any>,
  comment: string,
  eol: string,
): void {
  const dumped = yaml
    .dump({ [prefix]: mapping }, { lineWidth: -1, noRefs: true })
    .split('\n')
    .filter((line, i, all) => !(i === all.length - 1 && line === ''));
  if (comment) dumped[0] = `${prefix}: ${comment}`;
  replaceRange(
    lines,
    index,
    index + 1,
    dumped.map((line) => `${indent}${line}${eol}`),
  );
}

/**
 * Set `fx.features.<name>` without reformatting the rest of the config file.
 * Returns the updated text.
 */
export function setFeatureSetting(configText: string, name: string, value: unknown): string {
  const lines = splitLines(configText);
  const eol = eolOf(configText);
  const key = String(name);
  const fx = topLevel(lines, 'fx');

  if (!fx) {
    if (lines.length > 0 && !(lines[lines.length - 1] as string).endsWith('\n'))
      lines[lines.length - 1] = `${lines[lines.length - 1]}${eol}`;
    lines.push(`fx:${eol}`, `  features:${eol}`, ...featureValueLines(key, value, '    ', eol));
    return ensureValid(lines.join(''));
  }

  const { value: fxRest, comment: fxComment } = splitComment(fx.rest);
  if (fxRest !== '') {
    if (!fxRest.startsWith('{') || !fxRest.endsWith('}')) throw new Error('fx must be a block mapping to edit it');
    const mapping = parseValue(fxRest);
    if (!isPlainObject(mapping)) throw new Error('fx must be a mapping to edit it');
    const features = isPlainObject(mapping.features) ? mapping.features : {};
    features[key] = value;
    mapping.features = features;
    expandFlowMapping(lines, fx.index, '', 'fx', mapping, fxComment, eol);
    return ensureValid(lines.join(''));
  }

  const fxEnd = sectionEnd(lines, fx.index);
  const featuresSpan = mappingEntrySpans(lines, fx.index, fxEnd).find((span) => span.key === 'features');

  if (!featuresSpan) {
    const indent = childIndent(lines, fx.index, fxEnd);
    insertAt(lines, fxEnd, [`${indent}features:${eol}`, ...featureValueLines(key, value, `${indent}  `, eol)], eol);
    return ensureValid(lines.join(''));
  }

  const { value: rest, comment } = splitComment(featuresSpan.rest);
  if (rest !== '') {
    if (!rest.startsWith('{') || !rest.endsWith('}')) throw new Error('fx.features must be a block mapping to edit it');
    const mapping = parseValue(rest);
    if (!isPlainObject(mapping)) throw new Error('fx.features must be a mapping to edit it');
    mapping[key] = value;
    expandFlowMapping(lines, featuresSpan.index, featuresSpan.indent, 'features', mapping, comment, eol);
    return ensureValid(lines.join(''));
  }

  const childSpans = mappingEntrySpans(lines, featuresSpan.index, featuresSpan.end);
  const existing = childSpans.find((span) => span.key === key);
  if (existing) {
    let end = existing.end;
    while (end > existing.index + 1 && /^(?:[ \t]*#.*|[ \t]*)$/.test(content(lines[end - 1] as string))) end--;
    replaceRange(lines, existing.index, end, featureValueLines(key, value, existing.indent, eol));
  } else {
    const indent = childIndent(lines, featuresSpan.index, featuresSpan.end);
    insertAt(lines, featuresSpan.end, featureValueLines(key, value, indent, eol), eol);
  }
  return ensureValid(lines.join(''));
}

/**
 * Remove `fx.features.<name>` while keeping the rest of the file intact.
 * Returns the updated text.
 */
export function removeFeatureSetting(configText: string, name: string): string {
  const lines = splitLines(configText);
  const eol = eolOf(configText);
  const key = String(name);
  const fx = topLevel(lines, 'fx');
  if (!fx) return configText;

  const { value: fxRest } = splitComment(fx.rest);
  if (fxRest !== '') {
    if (!fxRest.startsWith('{') || !fxRest.endsWith('}')) throw new Error('fx must be a block mapping to edit it');
    const mapping = parseValue(fxRest);
    if (!isPlainObject(mapping) || !isPlainObject(mapping.features)) return configText;
    if (!Object.hasOwn(mapping.features, key)) return configText;
    delete mapping.features[key];
    const dumped = yaml
      .dump({ fx: mapping }, { lineWidth: -1, noRefs: true })
      .split('\n')
      .filter((line, i, all) => !(i === all.length - 1 && line === ''));
    replaceRange(
      lines,
      fx.index,
      fx.index + 1,
      dumped.map((line) => `${line}${eol}`),
    );
    return ensureValid(lines.join(''));
  }

  const fxEnd = sectionEnd(lines, fx.index);
  const featuresSpan = mappingEntrySpans(lines, fx.index, fxEnd).find((span) => span.key === 'features');
  if (!featuresSpan) return configText;

  const { value: rest, comment } = splitComment(featuresSpan.rest);
  if (rest !== '') {
    if (!rest.startsWith('{') || !rest.endsWith('}')) return configText;
    const mapping = parseValue(rest);
    if (!isPlainObject(mapping) || !Object.hasOwn(mapping, key)) return configText;
    delete mapping[key];
    if (Object.keys(mapping).length === 0)
      replaceRange(lines, featuresSpan.index, featuresSpan.index + 1, [
        `${featuresSpan.indent}features: {}${comment ? ` ${comment}` : ''}${eol}`,
      ]);
    else expandFlowMapping(lines, featuresSpan.index, featuresSpan.indent, 'features', mapping, comment, eol);
    return ensureValid(lines.join(''));
  }

  const childSpans = mappingEntrySpans(lines, featuresSpan.index, featuresSpan.end);
  const existing = childSpans.find((span) => span.key === key);
  if (!existing) return configText;
  let removeEnd = existing.end;
  while (removeEnd > existing.index + 1 && /^(?:[ \t]*#.*|[ \t]*)$/.test(content(lines[removeEnd - 1] as string)))
    removeEnd--;
  const blockEnd = featuresSpan.end - (removeEnd - existing.index);
  replaceRange(lines, existing.index, removeEnd, []);
  const stays = mappingEntrySpans(lines, featuresSpan.index, blockEnd);
  if (stays.length === 0) {
    const line = lines[featuresSpan.index] as string;
    lines[featuresSpan.index] =
      `${featuresSpan.indent}features: {}` + `${comment ? ` ${comment}` : ''}${ending(line) || eol}`;
  }
  return ensureValid(lines.join(''));
}

/**
 * Remove a top-level key and everything indented under it.
 * Returns the updated text.
 */
export function removeTopLevelKey(configText: string, key: string): string {
  const lines = splitLines(configText);
  const bounds = topLevelBounds(lines, String(key));
  if (!bounds) return configText;
  replaceRange(lines, bounds.index, bounds.end, []);
  return ensureValid(lines.join(''));
}

/**
 * Remove one `fx.<key>` entry.
 * Returns the updated text.
 */
export function removeFxKey(configText: string, key: string): string {
  const lines = splitLines(configText);
  const eol = eolOf(configText);
  const fx = topLevel(lines, 'fx');
  if (!fx) return configText;

  const { value: rest } = splitComment(fx.rest);
  if (rest !== '') {
    if (!rest.startsWith('{') || !rest.endsWith('}')) return configText;
    const mapping = parseValue(rest);
    if (!isPlainObject(mapping) || !Object.hasOwn(mapping, String(key))) return configText;
    delete mapping[String(key)];
    const dumped = yaml
      .dump({ fx: mapping }, { lineWidth: -1, noRefs: true })
      .split('\n')
      .filter((line, i, all) => !(i === all.length - 1 && line === ''));
    replaceRange(
      lines,
      fx.index,
      fx.index + 1,
      dumped.map((line) => `${line}${eol}`),
    );
    return ensureValid(lines.join(''));
  }

  const fxEnd = sectionEnd(lines, fx.index);
  const existing = mappingEntrySpans(lines, fx.index, fxEnd).find((span) => span.key === String(key));
  if (!existing) return configText;
  replaceRange(lines, existing.index, existing.end, []);
  return ensureValid(lines.join(''));
}

/**
 * Remove a top-level `features:` entry.
 * Returns the updated text.
 */
export function removeFeatureEntry(configText: string, name: string): string {
  const lines = splitLines(configText);
  const eol = eolOf(configText);
  const key = String(name);
  const bounds = topLevelBounds(lines, 'features');
  if (!bounds) return configText;

  if (bounds.inline) {
    const mapping = parseValue(bounds.inline);
    if (!isPlainObject(mapping) || !Object.hasOwn(mapping, key)) return configText;
    delete mapping[key];
    const rest = Object.keys(mapping).length ? ` ${JSON.stringify(mapping)}` : ' {}';
    const comment = bounds.comment ? ` ${bounds.comment}` : '';
    const line = lines[bounds.index] as string;
    lines[bounds.index] = `features:${rest}${comment}${/\r?\n$/.test(line) ? ending(line) : eol}`;
    return ensureValid(lines.join(''));
  }

  const spans = mappingEntrySpans(lines, bounds.index, bounds.end);
  const existing = spans.find((span) => span.key === key);
  if (!existing) return configText;

  replaceRange(lines, existing.index, existing.end, []);
  const end = bounds.end - (existing.end - existing.index);
  const remaining = mappingEntrySpans(lines, bounds.index, end);
  if (remaining.length === 0) {
    replaceRange(lines, bounds.index, end, [`features: {}${eol}`]);
  }
  return ensureValid(lines.join(''));
}
