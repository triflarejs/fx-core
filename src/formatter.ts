/**
 * Triflare Fx source formatter.
 *
 * The formatter walks the parsed AST to decide structure and spacing, and
 * replays the lexer's comment log to keep comments attached to the code around
 * them. Formatting never compiles a project, so it cannot change generated
 * project behavior, and running it twice produces no further changes.
 *
 * Canonical style:
 * - four-space indentation, one statement per line;
 * - `{` on the same line as its header, `} else {` for alternates;
 * - single spaces around operators, after commas, and after colons;
 * - double-quoted strings with minimal escapes;
 * - long expressions wrap to fit the line width;
 * - unchanged declaration order and project data.
 */
import { tokenizeWithComments } from './lexer.js';
import { parseTokens } from './parser.js';
import type { Comment, Node, Token } from './types.js';

const INDENT = '    ';
/** Maximum line width before expressions and headers break across lines. */
const PRINT_WIDTH = 100;

type Mode = 'flat' | 'break';

type Doc =
  | string
  | Doc[]
  | { type: 'group'; contents: Doc }
  | { type: 'indent'; contents: Doc }
  | { type: 'line'; flat: string; hard?: boolean }
  | { type: 'ifBreak'; broken: Doc; flat: Doc };

interface Command {
  indent: number;
  mode: Mode;
  doc: Doc;
}

function group(contents: Doc): Doc {
  return { type: 'group', contents };
}

function nest(contents: Doc): Doc {
  return { type: 'indent', contents };
}

function ifBreak(broken: Doc, flat: Doc = ''): Doc {
  return { type: 'ifBreak', broken, flat };
}

const line: Doc = { type: 'line', flat: ' ' };
const softline: Doc = { type: 'line', flat: '' };

function joinDocs(separator: Doc, items: Doc[]): Doc[] {
  const result: Doc[] = [];
  items.forEach((item, index) => {
    if (index > 0) result.push(separator);
    result.push(item);
  });
  return result;
}

/**
 * Whether `next` fits on the current line in flat mode, including the rest of
 * the pending commands up to the next line break.
 */
function fits(next: Doc, rest: Command[], remaining: number): boolean {
  let width = remaining;
  let restIndex = rest.length;
  const stack: Command[] = [{ indent: 0, mode: 'flat', doc: next }];

  while (width >= 0) {
    if (stack.length === 0) {
      if (restIndex === 0) return true;
      stack.push(rest[--restIndex]);
      continue;
    }
    const { indent: level, mode, doc } = stack.pop() as Command;
    if (typeof doc === 'string') {
      width -= doc.length;
      continue;
    }
    if (Array.isArray(doc)) {
      for (let index = doc.length - 1; index >= 0; index -= 1) stack.push({ indent: level, mode, doc: doc[index] });
      continue;
    }
    switch (doc.type) {
      case 'group':
        stack.push({ indent: level, mode, doc: doc.contents });
        break;
      case 'indent':
        stack.push({ indent: level + 1, mode, doc: doc.contents });
        break;
      case 'line':
        if (mode === 'flat') {
          if (doc.hard) return false;
          width -= doc.flat.length;
        } else {
          // The next pending line break ends the line being measured.
          return true;
        }
        break;
      case 'ifBreak':
        stack.push({ indent: level, mode, doc: mode === 'break' ? doc.broken : doc.flat });
        break;
    }
  }
  return false;
}

/** Render a document into source lines, including the leading indentation. */
function printDoc(doc: Doc, baseIndent: number): string[] {
  const lines: string[] = [];
  let current = INDENT.repeat(baseIndent);
  let column = current.length;
  const stack: Command[] = [{ indent: baseIndent, mode: 'break', doc }];

  while (stack.length > 0) {
    const { indent: level, mode, doc } = stack.pop() as Command;
    if (typeof doc === 'string') {
      current += doc;
      column += doc.length;
      continue;
    }
    if (Array.isArray(doc)) {
      for (let index = doc.length - 1; index >= 0; index -= 1) stack.push({ indent: level, mode, doc: doc[index] });
      continue;
    }
    switch (doc.type) {
      case 'group': {
        const nextMode: Mode =
          mode === 'flat' ? 'flat' : fits(doc.contents, stack, PRINT_WIDTH - column) ? 'flat' : 'break';
        stack.push({ indent: level, mode: nextMode, doc: doc.contents });
        break;
      }
      case 'indent':
        stack.push({ indent: level + 1, mode, doc: doc.contents });
        break;
      case 'line':
        if (mode === 'flat' && !doc.hard) {
          current += doc.flat;
          column += doc.flat.length;
        } else {
          lines.push(current.replace(/[ \t]+$/, ''));
          current = INDENT.repeat(level);
          column = current.length;
        }
        break;
      case 'ifBreak':
        stack.push({ indent: level, mode, doc: mode === 'break' ? doc.broken : doc.flat });
        break;
    }
  }
  lines.push(current.replace(/[ \t]+$/, ''));
  return lines;
}

/** Binding strength of binary operators; larger binds tighter. */
const PRECEDENCE: Record<string, number> = {
  or: 1,
  '??': 2,
  and: 3,
  '==': 4,
  '!=': 4,
  '<': 4,
  '<=': 4,
  '>': 4,
  '>=': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
  '%': 6,
};

const UNARY_PRECEDENCE = 7;

function escapeString(value: unknown): string {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function stringLiteral(value: unknown): string {
  return `"${escapeString(value)}"`;
}

function isIdentifier(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

function mapKey(key: string): string {
  return isIdentifier(key) ? key : stringLiteral(key);
}

/**
 * A comma-separated list with delimiters that stays on one line when it fits
 * and puts each item on its own indented line otherwise.
 */
function commaList(open: string, close: string, items: Doc[], spaced: boolean, trailingComma = true): Doc {
  if (items.length === 0) return `${open}${close}`;
  const edge = spaced ? line : softline;
  return group([open, nest([edge, joinDocs([',', line], items)]), trailingComma ? ifBreak(',') : '', edge, close]);
}

/**
 * Render an expression, adding parentheses only where the AST needs them to
 * survive a round trip through the parser.
 *
 * @param node expression node
 * @param minimum lowest precedence allowed without parentheses
 * @param parentOperator operator receiving this expression
 */
function renderExpression(node: Node, minimum = 0, parentOperator?: string): Doc {
  switch (node.type) {
    case 'Number':
      return String(node.value);
    case 'String':
      return stringLiteral(node.value);
    case 'Boolean':
      return node.value ? 'true' : 'false';
    case 'Null':
      return 'null';
    case 'Identifier':
      return node.name;
    case 'Call':
      return [
        node.name,
        commaList(
          '(',
          ')',
          node.args.map((arg: Node) => renderExpression(arg)),
          false,
        ),
      ];
    case 'Member':
      // Member access binds tighter than every operator. Break before the dot
      // only when the whole access is too long for its line.
      return group([renderExpression(node.object), nest([softline, '.', node.property])]);
    case 'Index':
      return group([renderExpression(node.object), '[', nest([softline, renderExpression(node.index)]), softline, ']']);
    case 'ArrayLiteral':
      return commaList(
        '[',
        ']',
        node.items.map((item: Node) => renderExpression(item)),
        false,
      );
    case 'ObjectLiteral': {
      if (node.entries.length === 0) return '{}';
      const entries = node.entries.map((entry: any) => [mapKey(entry.key), ': ', renderExpression(entry.value)]);
      return commaList('{', '}', entries, true);
    }
    case 'Unary': {
      const operand = renderExpression(node.operand, UNARY_PRECEDENCE, node.op);
      if (node.op === 'not') {
        const text: Doc = ['not ', operand];
        return parentOperator && !['and', 'or', 'not'].includes(parentOperator) ? ['(', text, ')'] : text;
      }
      // `--x` is legal but reads like a decrement waiting to happen.
      const nested = node.operand.type === 'Unary' && node.operand.op === '-';
      return ['-', nested ? ['(', operand, ')'] : operand];
    }
    case 'Binary': {
      const precedence = PRECEDENCE[node.op] ?? 0;
      // Flatten a left-associative chain of the same precedence so a broken
      // chain lines up at one indentation instead of stepping inward.
      const rest: Array<{ op: string; node: Node }> = [];
      let current = node;
      while (current.type === 'Binary' && (PRECEDENCE[current.op] ?? 0) === precedence) {
        rest.unshift({ op: current.op, node: current.right });
        current = current.left;
      }
      const firstOperator = rest[0]?.op ?? node.op;
      const parts: Doc[] = [renderExpression(current, precedence, firstOperator)];
      for (const item of rest) {
        // Right operands need parentheses at equal precedence to keep left
        // associativity from regrouping them, e.g. `a - (b - c)`.
        const right = renderExpression(item.node, precedence + 1, item.op);
        parts.push(nest([line, item.op, ' ', right]));
      }
      const text = group(parts);
      return precedence < minimum ? ['(', text, ')'] : text;
    }
    default:
      throw new Error(`Cannot format expression node ${node.type}`);
  }
}

/** Render a hat event: a bare name when it takes no arguments. */
function renderEvent(event: Node): Doc {
  const name = event.segments.join('.');
  if (event.args.length === 0) return name;
  return [
    name,
    commaList(
      '(',
      ')',
      event.args.map((arg: Node) => renderExpression(arg)),
      false,
    ),
  ];
}

/** Group statements so the formatter can insert stable blank lines. */
function category(node: Node): string {
  switch (node.type) {
    case 'StageDecl':
    case 'SpriteDecl':
      return 'declaration';
    case 'PropertyDecl':
      return 'property';
    case 'VarDecl':
    case 'ListDecl':
      return 'data';
    case 'FunctionDecl':
      return 'function';
    case 'HatDecl':
    case 'TestDecl':
      return 'script';
    default:
      return 'statement';
  }
}

/** Whether two adjacent statements belong in separate visual groups. */
function needsBlankLine(previous: Node, next: Node): boolean {
  const before = category(previous);
  const after = category(next);
  if (before !== after) return true;
  return before === 'declaration' || before === 'function' || before === 'script';
}

class Formatter {
  sourceLines: string[];
  tokens: Token[];
  comments: Comment[];
  commentIndex: number;
  tokenIndexes: Map<Token, number>;
  out: string[];
  program: Node;

  constructor(source: string, file: string) {
    const { tokens, comments } = tokenizeWithComments(source, file);
    this.sourceLines = source.split(/\r?\n/);
    this.tokens = tokens;
    this.comments = comments;
    this.commentIndex = 0;
    this.tokenIndexes = new Map<Token, number>();
    tokens.forEach((token, index) => this.tokenIndexes.set(token, index));
    this.out = [];
    this.program = parseTokens(tokens, source, file);
  }

  /** Token index for a loc that the parser took straight from the lexer. */
  tokenIndexOf(token: Token | undefined): number {
    if (!token) return this.tokens.length - 1;
    return this.tokenIndexes.get(token) ?? this.tokens.length - 1;
  }

  /** First token with `value` at or after `from`, or -1. */
  findToken(from: number, value: string): number {
    for (let index = Math.max(0, from); index < this.tokens.length; index += 1)
      if (this.tokens[index].value === value) return index;
    return -1;
  }

  /** Index of the `}` matching the `{` at `open`. */
  matchBrace(open: number): number {
    let depth = 0;
    for (let index = open; index < this.tokens.length; index += 1) {
      const token = this.tokens[index];
      if (token.type !== 'punct') continue;
      if (token.value === '{') depth += 1;
      else if (token.value === '}') {
        depth -= 1;
        if (depth === 0) return index;
      }
    }
    return this.tokens.length - 1;
  }

  /** Token span of a node's block body. */
  bodySpan(node: Node): { open: number; close: number } {
    const open = this.findToken(this.tokenIndexOf(node.loc), '{');
    return { open, close: this.matchBrace(open) };
  }

  /** Print a layout document and append its lines to the output. */
  emit(doc: Doc, level: number): void {
    for (const outputLine of printDoc(doc, level)) this.out.push(outputLine);
  }

  /** Whether a comment can share the previous output line. */
  canInline(comment: Comment): boolean {
    if (/\r(?!$)|\n/.test(comment.text)) return false;
    if (this.out.length === 0) return false;
    if (this.out[this.out.length - 1].trim() === '') return false;
    const previous = this.tokens[comment.after - 1];
    return Boolean(previous && previous.line === comment.line);
  }

  /** Attach only the trailing comments that belong on the previous line. */
  flushInline(limit: number): void {
    while (this.commentIndex < this.comments.length) {
      const comment = this.comments[this.commentIndex];
      if (comment.after > limit || !this.canInline(comment)) return;
      this.commentIndex += 1;
      this.out[this.out.length - 1] += ` ${comment.text.trim()}`;
    }
  }

  /**
   * Emit every comment that appears before token `limit`.
   *
   * @param limit emit comments before this token index
   * @param indent indentation depth
   */
  flush(limit: number, indent: number): void {
    const pad = INDENT.repeat(indent);
    while (this.commentIndex < this.comments.length) {
      const comment = this.comments[this.commentIndex];
      if (comment.after > limit) break;
      this.commentIndex += 1;
      // The lexer includes the CR of a CRLF terminator in line comments.
      const text = comment.text.startsWith('//') ? comment.text.replace(/\r$/, '') : comment.text;
      const lines = text
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+$/gm, '')
        .split('\n');
      if (lines.length === 1 && this.canInline(comment)) {
        this.out[this.out.length - 1] += ` ${lines[0].trim()}`;
        continue;
      }
      this.out.push(`${pad}${lines[0]}`);
      for (let index = 1; index < lines.length; index += 1) this.out.push(lines[index]);
    }
  }

  pushBlank(): void {
    if (this.out.length === 0) return;
    if (this.out[this.out.length - 1] === '') return;
    this.out.push('');
  }

  /** Whether the source has a blank line strictly between two lines. */
  hasBlankBetween(fromLine: number, toLine: number): boolean {
    for (let line = fromLine + 1; line < toLine; line += 1)
      if ((this.sourceLines[line - 1] ?? '').trim() === '') return true;
    return false;
  }

  /**
   * Render a statement list, flushing comments between its statements.
   *
   * Blank lines are canonical: declarations, functions and scripts are always
   * separated, an intentional single blank line in the source survives, and
   * runs of blank lines collapse to one.
   */
  renderBody(items: Node[], indent: number, closeIndex: number): void {
    items.forEach((item, index) => {
      const start = this.tokenIndexOf(item.loc);
      if (index > 0) {
        this.flushInline(start);
        const previousLine = this.tokens[start - 1]?.line ?? 0;
        if (needsBlankLine(items[index - 1], item) || this.hasBlankBetween(previousLine, item.loc?.line ?? 0))
          this.pushBlank();
      }
      const pending = this.comments[this.commentIndex];
      this.flush(start, indent);
      // Keep a file header comment separated from the first declaration, or a
      // leading comment inside a block separated from the code it introduces.
      if (index === 0 && pending && pending.after <= start) {
        const last = this.comments[this.commentIndex - 1];
        const endLine = last.line + (last.text.match(/\n/g)?.length ?? 0);
        if (this.hasBlankBetween(endLine, item.loc?.line ?? 0)) this.pushBlank();
      }
      this.renderItem(item, indent);
    });
    this.flush(closeIndex, indent);
  }

  /** Render the block body of a node that owns braces. */
  renderNodeBody(node: Node, indent: number): void {
    this.renderBody(node.body, indent + 1, this.bodySpan(node).close);
  }

  renderItem(node: Node, indent: number): void {
    const pad = INDENT.repeat(indent);
    switch (node.type) {
      case 'StageDecl':
        this.out.push(`${pad}stage {`);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      case 'SpriteDecl': {
        const modifier = node.partial ? 'partial ' : '';
        this.out.push(`${pad}${modifier}sprite ${stringLiteral(node.name)} {`);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      }
      case 'IncludeDecl':
        this.emit(['include ', stringLiteral(node.path), ';'], indent);
        return;
      case 'PropertyDecl':
        this.renderProperty(node, indent);
        return;
      case 'VarDecl': {
        const head: Doc[] = [`${node.cloud ? 'cloud ' : ''}let ${node.name}`];
        if (node.init) head.push(' = ', renderExpression(node.init));
        head.push(';');
        this.emit(head, indent);
        return;
      }
      case 'TempVarDecl': {
        const head: Doc[] = [`${node.kind} let ${node.name}`];
        if (node.init) head.push(' = ', renderExpression(node.init));
        head.push(';');
        this.emit(head, indent);
        return;
      }
      case 'ListDecl':
        this.emit(
          [
            `list ${node.name} = `,
            commaList(
              '[',
              ']',
              node.items.map((item: Node) => renderExpression(item)),
              false,
            ),
            ';',
          ],
          indent,
        );
        return;
      case 'FunctionDecl': {
        const modifiers = `${node.returns ? 'returning ' : ''}${node.warp ? 'warp ' : ''}`;
        const params = node.params.map((param: Node) => (param.type ? `${param.name}: ${param.type}` : param.name));
        this.emit([`${modifiers}function ${node.name}`, commaList('(', ')', params, false), ' {'], indent);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      }
      case 'HatDecl':
        this.emit(['when ', renderEvent(node.event), ' {'], indent);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      case 'TestDecl':
        this.emit(`test ${stringLiteral(node.name)}${node.seed != null ? ` with seed ${node.seed}` : ''} {`, indent);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      case 'FakeDecl': {
        const params = node.params.map((param: string) => param);
        const returns = node.returns ? [' returns ', renderExpression(node.returns)] : [];
        this.emit(['fake ', node.name, commaList('(', ')', params, false, false), ...returns, ';'], indent);
        return;
      }
      case 'Defer':
        this.out.push(`${pad}defer {`);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      case 'Match':
        this.renderMatch(node, indent);
        return;
      case 'Expect': {
        const text: Doc[] = ['expect ', renderExpression(node.value)];
        if (node.message) text.push(', ', stringLiteral(node.message));
        text.push(';');
        this.emit(text, indent);
        return;
      }
      case 'If':
        this.renderIf(node, indent);
        return;
      case 'Repeat':
        this.emit(group(['repeat (', nest([softline, renderExpression(node.count)]), softline, ') {']), indent);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      case 'While':
        this.emit(group(['while (', nest([softline, renderExpression(node.cond)]), softline, ') {']), indent);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      case 'Forever':
        this.out.push(`${pad}forever {`);
        this.renderNodeBody(node, indent);
        this.out.push(`${pad}}`);
        return;
      case 'Return': {
        const text: Doc[] = ['return'];
        if (node.value) text.push(' ', renderExpression(node.value));
        text.push(';');
        this.emit(text, indent);
        return;
      }
      case 'Assign': {
        const target = node.target ?? { type: 'Identifier', name: node.name };
        this.emit([renderExpression(target), ` ${node.op} `, renderExpression(node.value), ';'], indent);
        return;
      }
      case 'Delete':
        this.emit(['delete ', renderExpression(node.target), ';'], indent);
        return;
      case 'BlockCall':
        this.renderBlockCall(node, indent);
        return;
      default:
        throw new Error(`Cannot format statement node ${node.type}`);
    }
  }

  renderProperty(node: Node, indent: number): void {
    const pad = INDENT.repeat(indent);
    if (!Array.isArray(node.value)) {
      this.emit([`${node.key}: `, renderExpression(node.value), ';'], indent);
      return;
    }
    if (node.value.length === 0) {
      this.out.push(`${pad}${node.key}: {};`);
      return;
    }
    const span = this.bodySpan(node);
    const inner = INDENT.repeat(indent + 1);
    this.out.push(`${pad}${node.key}: {`);
    node.value.forEach((entry, index) => {
      this.flush(this.tokenIndexOf(entry.loc), indent + 1);
      const comma = index === node.value.length - 1 ? '' : ',';
      this.out.push(`${inner}${mapKey(entry.key)}: ${stringLiteral(entry.value)}${comma}`);
    });
    this.flush(span.close, indent + 1);
    this.out.push(`${pad}};`);
  }

  /** Find the `else` token that follows a block's closing brace. */
  elseIndexAfter(close: number): number {
    const index = this.findToken(close + 1, 'else');
    return index === close + 1 ? index : -1;
  }

  renderIf(node: Node, indent: number, prefix = ''): void {
    const pad = INDENT.repeat(indent);
    const span = this.bodySpan(node);
    this.emit(group([`${prefix}if (`, nest([softline, renderExpression(node.cond)]), softline, ') {']), indent);
    this.renderBody(node.then, indent + 1, span.close);
    if (!node.else) {
      this.out.push(`${pad}}`);
      return;
    }
    const elseIndex = this.elseIndexAfter(span.close);
    // Comments between `}` and `else` cannot sit on their own line without
    // breaking the statement, so keep them inside the preceding block.
    if (elseIndex !== -1) this.flush(elseIndex, indent + 1);
    if (node.else.length === 1 && node.else[0].type === 'If') {
      this.renderIf(node.else[0], indent, '} else ');
      return;
    }
    const elseOpen = elseIndex === -1 ? span.close + 1 : elseIndex + 1;
    const elseClose = this.matchBrace(elseOpen);
    this.out.push(`${pad}} else {`);
    this.renderBody(node.else, indent + 1, elseClose);
    this.out.push(`${pad}}`);
  }

  renderMatch(node: Node, indent: number): void {
    const pad = INDENT.repeat(indent);
    const casePad = INDENT.repeat(indent + 1);
    this.emit(['match ', renderExpression(node.value), ' {'], indent);
    for (const kase of node.cases) {
      this.flush(this.tokenIndexOf(kase.loc), indent + 1);
      const labels = kase.labels.map((label: Node) => renderExpression(label));
      this.emit(['case ', joinDocs(', ', labels), ' {'], indent + 1);
      const span = this.bodySpan(kase);
      this.renderBody(kase.body, indent + 2, span.close);
      this.out.push(`${casePad}}`);
    }
    const outer = this.bodySpan(node);
    if (node.else) {
      const lastSpan = node.cases.length ? this.bodySpan(node.cases[node.cases.length - 1]) : null;
      const elseStart = lastSpan ? lastSpan.close + 1 : outer.open + 1;
      const elseIndex = this.findToken(elseStart, 'else');
      const elseOpen = this.findToken(elseIndex + 1, '{');
      const elseClose = this.matchBrace(elseOpen);
      this.flush(elseIndex, indent + 1);
      this.out.push(`${casePad}else {`);
      this.renderBody(node.else, indent + 2, elseClose);
      this.out.push(`${casePad}}`);
    }
    this.flush(outer.close, indent);
    this.out.push(`${pad}}`);
  }

  renderBlockCall(node: Node, indent: number): void {
    const pad = INDENT.repeat(indent);
    const args = node.args.map((arg: Node) => renderExpression(arg));
    // `control.forever { }` reads better than `control.forever() { }`, and the
    // parser treats them identically.
    const head: Doc = node.body && node.args.length === 0 ? node.name : [node.name, commaList('(', ')', args, false)];
    if (!node.body) {
      this.emit([head, ';'], indent);
      return;
    }
    const span = this.bodySpan(node);
    this.emit([head, ' {'], indent);
    this.renderBody(node.body, indent + 1, span.close);
    if (!node.else) {
      this.out.push(`${pad}}`);
      return;
    }
    const elseIndex = this.elseIndexAfter(span.close);
    if (elseIndex !== -1) this.flush(elseIndex, indent + 1);
    const elseOpen = elseIndex === -1 ? span.close + 1 : elseIndex + 1;
    const elseClose = this.matchBrace(elseOpen);
    this.out.push(`${pad}} else {`);
    this.renderBody(node.else, indent + 1, elseClose);
    this.out.push(`${pad}}`);
  }

  format(): string {
    const units = [];
    if (this.program.stage) units.push(this.program.stage);
    units.push(...this.program.sprites, ...this.program.topItems, ...this.program.tests);
    if (Array.isArray(this.program.includes)) units.push(...this.program.includes);
    // Preserve the order declarations had in this file; only separate them.
    units.sort((a, b) => this.tokenIndexOf(a.loc) - this.tokenIndexOf(b.loc));
    this.renderBody(units, 0, this.tokens.length - 1);
    if (this.out.length === 0) return '';
    return `${this.out.join('\n')}\n`;
  }
}

/**
 * Format Triflare Fx source into the canonical style.
 *
 * Throws `LexError`/`ParseError` with source locations when the input cannot
 * be parsed; callers must leave such files untouched.
 *
 */
export function formatSource(source: string, file = '<input>'): string {
  return new Formatter(source, file).format();
}
