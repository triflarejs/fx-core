/**
 * Triflare Fx parser.
 *
 * Recursive-descent parser turning a token stream into a small, explicit AST.
 * Triflare Fx is intentionally context-free: keywords are recognised by shape
 * (`sprite "..."`, `when <event>`, `let ...`) rather than being reserved words.
 */
import { tokenizeWithComments } from './lexer.js';
import { ParseError } from './errors.js';
import { attachComments } from './comments.js';
import type { Node, NodeSpan, Token, TokenType } from './types.js';

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=']);
const PROPERTY_KEYS = new Set([
  'layer',
  'costumes',
  'sounds',
  'visible',
  'x',
  'y',
  'size',
  'direction',
  'rotationStyle',
  'draggable',
  'costume',
  'monitor',
]);

class Parser {
  tokens: Token[];
  source: string;
  file: string;
  pos: number;
  spans: WeakMap<Node, NodeSpan>;

  constructor(tokens: Token[], source: string, file: string) {
    this.tokens = tokens;
    this.source = source;
    this.file = file;
    this.pos = 0;
    // Brace tokens for every body, kept out of the AST so comments can be
    // placed by source range without changing the node shapes.
    this.spans = new WeakMap();
  }

  /** Record the braces surrounding a node's body (and else branch). */
  span(
    node: Node,
    bodyOpen: Token | null,
    bodyClose: Token | null,
    elseOpen: Token | null = null,
    elseClose: Token | null = null,
  ): Node {
    this.spans.set(node, { bodyOpen, bodyClose, elseOpen, elseClose });
    return node;
  }

  peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  next(): Token {
    return this.tokens[this.pos++] as Token;
  }

  at(value: string, type?: TokenType): boolean {
    const tok = this.peek();
    if (type && tok.type !== type) return false;
    return tok.value === value;
  }

  atIdent(value: string): boolean {
    const tok = this.peek();
    return tok.type === 'ident' && tok.value === value;
  }

  atPunct(value: string): boolean {
    const tok = this.peek();
    return tok.type === 'punct' && tok.value === value;
  }

  eat(value: string, type?: TokenType): Token | null {
    if (this.at(value, type)) {
      return this.next();
    }
    return null;
  }

  expect(value: string, type?: TokenType): Token {
    if (this.at(value, type)) return this.next();
    this.fail(`Expected ${JSON.stringify(value)} but found ${this.describe(this.peek())}`);
  }

  expectIdent(): string {
    const tok = this.peek();
    if (tok.type !== 'ident') this.fail(`Expected an identifier but found ${this.describe(tok)}`);
    return this.next().value;
  }

  expectType(type: TokenType, what: string = type): Token {
    const tok = this.peek();
    if (tok.type !== type) this.fail(`Expected ${what} but found ${this.describe(tok)}`);
    return this.next();
  }

  describe(tok: Token): string {
    if (tok.type === 'eof') return 'end of file';
    if (tok.type === 'string') return `string ${JSON.stringify(tok.value)}`;
    return JSON.stringify(tok.value);
  }

  fail(message: string, tok: Token = this.peek()): never {
    throw new ParseError(message, {
      file: this.file,
      line: tok.line,
      column: tok.column,
      source: this.source,
    });
  }

  // ------------------------------------------------------------------ core

  parse(): Node {
    const sprites: Node[] = [];
    let stage: Node | null = null;
    const topItems: Node[] = [];
    const tests: Node[] = [];
    const includes: Node[] = [];

    while (this.peek().type !== 'eof') {
      if (
        this.atIdent('partial') &&
        this.peek(1).type === 'ident' &&
        this.peek(1).value === 'sprite' &&
        this.peek(2).type === 'string'
      ) {
        const tok = this.next();
        sprites.push(this.parseSprite(true, tok));
      } else if (this.atIdent('sprite') && this.peek(1).type === 'string') {
        sprites.push(this.parseSprite());
      } else if (this.atIdent('stage') && this.peek(1).type === 'punct' && this.peek(1).value === '{') {
        if (stage) this.fail('A project may only declare one stage');
        stage = this.parseStage();
      } else if (
        this.atIdent('test') &&
        this.peek(1).type === 'string' &&
        ((this.peek(2).type === 'punct' && this.peek(2).value === '{') ||
          (this.peek(2).type === 'ident' &&
            this.peek(2).value === 'with' &&
            this.peek(3).type === 'ident' &&
            this.peek(3).value === 'seed'))
      ) {
        tests.push(this.parseTestDecl());
      } else if (this.atIdent('include') && this.peek(1).type === 'string') {
        includes.push(this.parseIncludeDecl());
      } else {
        topItems.push(this.parseBodyItem());
      }
    }

    return { type: 'Program', stage, sprites, topItems, tests, includes };
  }

  /** `include "name";` — merge another file or library project. */
  parseIncludeDecl(): Node {
    const tok = this.expect('include');
    const path = this.expectType('string', 'a library name or path').value;
    this.expect(';');
    return { type: 'IncludeDecl', path, loc: tok };
  }

  /** `test "name" { ... }` — only valid in test files. */
  parseTestDecl(): Node {
    const tok = this.expect('test');
    const name = this.expectType('string', 'a test name string').value;
    let seed: number | null = null;
    if (this.atIdent('with')) {
      this.next();
      if (!this.atIdent('seed')) this.fail('Expected "seed" after "with"');
      this.next();
      let sign = 1;
      if (this.eat('-')) sign = -1;
      const seedTok = this.expectType('number', 'a seed number');
      seed = sign * Number(seedTok.value);
      if (!Number.isFinite(seed)) this.fail('Test seed must be a finite number', seedTok);
    }
    const { body, open, close } = this.parseBlockBody(true);
    return this.span({ type: 'TestDecl', name, seed, body, loc: tok }, open, close);
  }

  /** `fake Target.block(name) returns expr;` — only valid in test files. */
  parseFake(): Node {
    const tok = this.expect('fake');
    const name = this.parseQualifiedName();
    this.expect('(');
    const params: string[] = [];
    if (!this.atPunct(')')) {
      do {
        params.push(this.expectIdent());
      } while (this.eat(','));
    }
    this.expect(')');
    let returns: Node | null = null;
    if (this.atIdent('returns')) {
      this.next();
      returns = this.parseExpression();
    }
    this.expect(';');
    return { type: 'FakeDecl', name: name.name, segments: name.segments, params, returns, loc: tok };
  }

  /** `defer { ... }` — direct cleanup for a script or function body. */
  parseDefer(): Node {
    const tok = this.expect('defer');
    const { body, open, close } = this.parseBlockBody(true);
    return this.span({ type: 'Defer', body, loc: tok }, open, close);
  }

  /** `match value { case a, b { ... } else { ... } }` */
  parseMatch(): Node {
    const tok = this.expect('match');
    const value = this.parseExpression();
    const open = this.expect('{');
    const cases: Node[] = [];
    while (this.atIdent('case')) {
      const caseTok = this.next();
      const labels: Node[] = [];
      do {
        labels.push(this.parseExpression());
      } while (this.eat(','));
      const block = this.parseBlockBody(true);
      const caseNode: Node = { type: 'MatchCase', labels, body: block.body, loc: caseTok };
      this.span(caseNode, block.open, block.close);
      cases.push(caseNode);
    }
    let elseBody: Node[] | null = null;
    let elseOpen: Token | null = null;
    let elseClose: Token | null = null;
    if (this.atIdent('else')) {
      this.next();
      const block = this.parseBlockBody(true);
      elseBody = block.body;
      elseOpen = block.open;
      elseClose = block.close;
    }
    const close = this.expect('}');
    if (cases.length === 0) this.fail('match needs at least one case', tok);
    return this.span({ type: 'Match', value, cases, else: elseBody, loc: tok }, open, close, elseOpen, elseClose);
  }

  /** `expect <expression>[, "message"];` */
  parseExpect(): Node {
    const tok = this.expect('expect');
    const value = this.parseExpression();
    let message = null;
    if (this.eat(',')) message = this.expectType('string', 'an assertion message string').value;
    this.expect(';');
    return { type: 'Expect', value, message, loc: tok };
  }

  parseSprite(partial = false, startTok: Token | null = null): Node {
    const tok = this.expect('sprite');
    const name = this.expectType('string', 'a sprite name string').value;
    const { body, open, close } = this.parseBlockBody(true);
    return this.span(
      {
        type: 'SpriteDecl',
        name,
        body,
        loc: startTok ?? tok,
        // Tokens are the brace's position, needed to insert declarations into
        // the body when the brace is not on the declaration line.
        open,
        partial,
      },
      open,
      close,
    );
  }

  parseStage(): Node {
    const tok = this.expect('stage');
    const { body, open, close } = this.parseBlockBody(true);
    return this.span({ type: 'StageDecl', name: 'Stage', body, loc: tok, open }, open, close);
  }

  /** Parse a `{ ... }` body, returning its items only. */
  parseBlockBody(withOpen?: false): Node[];
  /** Parse a `{ ... }` body, also returning its brace tokens. */
  parseBlockBody(withOpen: true): { body: Node[]; open: Token; close: Token };
  parseBlockBody(withOpen = false): Node[] | { body: Node[]; open: Token; close: Token } {
    const open = this.expect('{');
    const items: Node[] = [];
    while (!this.atPunct('}')) {
      if (this.peek().type === 'eof') this.fail('Unterminated block; expected "}"');
      items.push(this.parseBodyItem());
    }
    const close = this.expect('}');
    return withOpen ? { body: items, open, close } : items;
  }

  parseBodyItem(): Node {
    const tok = this.peek();

    if (tok.type === 'ident') {
      switch (tok.value) {
        case 'let':
          return this.parseVarDecl(false);
        case 'cloud':
          if (this.peek(1).type === 'ident' && this.peek(1).value === 'let') {
            return this.parseVarDecl(true);
          }
          break;
        case 'thread':
        case 'runtime':
          if (this.peek(1).type === 'ident' && this.peek(1).value === 'let') {
            return this.parseTempVarDecl(tok.value);
          }
          break;
        case 'list':
          if (this.peek(1).type === 'ident') {
            return this.parseListDecl();
          }
          break;
        case 'function':
          return this.parseFunctionDecl(false, false);
        case 'returning':
        case 'warp': {
          const otherModifier = tok.value === 'returning' ? 'warp' : 'returning';
          const combined = this.peek(1).type === 'ident' && this.peek(1).value === otherModifier;
          if (this.peek(combined ? 2 : 1).type === 'ident' && this.peek(combined ? 2 : 1).value === 'function') {
            return this.parseFunctionDecl(tok.value === 'returning' || combined, tok.value === 'warp' || combined);
          }
          break;
        }
        case 'when':
          return this.parseHat();
        case 'expect':
          // A complete call or assignment stays a normal statement. An
          // expression continuing after the closing parenthesis is an assertion.
          if (!(this.peek(1).type === 'punct' && ASSIGN_OPS.has(this.peek(1).value)) && !this.isExpectCall())
            return this.parseExpect();
          break;
        case 'if':
          return this.parseIf();
        case 'match':
          return this.parseMatch();
        case 'defer':
          if (this.peek(1).type === 'punct' && this.peek(1).value === '{') return this.parseDefer();
          break;
        case 'fake':
          if (this.peek(1).type === 'ident') return this.parseFake();
          break;
        case 'repeat':
          return this.parseRepeat();
        case 'while':
          return this.parseWhile();
        case 'forever':
          return this.parseForever();
        case 'return':
          return this.parseReturn();
        case 'delete':
          if (this.peek(1).type === 'ident') return this.parseDelete();
          break;
        default:
          break;
      }

      if (PROPERTY_KEYS.has(tok.value) && this.peek(1).type === 'punct' && this.peek(1).value === ':') {
        return this.parseProperty();
      }
    }

    return this.parseSimpleStatement();
  }

  isExpectCall(): boolean {
    if (this.peek(1).type !== 'punct' || this.peek(1).value !== '(') return false;
    let depth = 0;
    for (let offset = 1; this.peek(offset).type !== 'eof'; offset++) {
      const token = this.peek(offset);
      if (token.type !== 'punct') continue;
      if (token.value === '(') depth++;
      if (token.value === ')' && --depth === 0) {
        const next = this.peek(offset + 1);
        return next.type === 'punct' && [';', '{'].includes(next.value);
      }
    }
    return false;
  }

  parseVarDecl(cloud: boolean): Node {
    const tok = cloud ? this.expect('cloud') : this.expect('let');
    if (cloud) this.expect('let');
    const name = this.expectIdent();
    let init = null;
    if (this.eat('=')) init = this.parseExpression();
    this.expect(';');
    return { type: 'VarDecl', name, init, cloud, loc: tok };
  }

  parseTempVarDecl(kind: string): Node {
    const tok = this.next();
    this.expect('let');
    const name = this.expectIdent();
    let init = null;
    if (this.eat('=')) init = this.parseExpression();
    this.expect(';');
    return { type: 'TempVarDecl', kind, name, init, loc: tok };
  }

  parseListDecl(): Node {
    const tok = this.expect('list');
    const name = this.expectIdent();
    let items: Node[] = [];
    if (this.eat('=')) {
      this.expect('[');
      items = this.parseExpressionList(']');
      this.expect(']');
    }
    this.expect(';');
    return { type: 'ListDecl', name, items, loc: tok };
  }

  parseFunctionDecl(returns: boolean, warp: boolean): Node {
    const tok = this.peek();
    while (this.atIdent('returning') || this.atIdent('warp')) this.next();
    this.expect('function');
    const name = this.expectIdent();
    this.expect('(');
    const params = [];
    while (!this.atPunct(')')) {
      const ptok = this.peek();
      const paramName = this.expectIdent();
      let boolean = false;
      let type = null;
      // Optional type annotation: `flag: boolean`
      if (this.eat(':')) {
        type = this.expectIdent();
        if (type === 'boolean') boolean = true;
        else if (type !== 'number' && type !== 'string') {
          this.fail(`Unknown parameter type ${JSON.stringify(type)}`, ptok);
        }
      }
      params.push({ name: paramName, boolean, type });
      if (!this.eat(',')) break;
    }
    this.expect(')');
    const { body, open, close } = this.parseBlockBody(true);
    return this.span({ type: 'FunctionDecl', name, params, returns, warp, body, loc: tok }, open, close);
  }

  parseHat(): Node {
    const tok = this.expect('when');
    const event = this.parseCallOrIdentifier();
    const { body, open, close } = this.parseBlockBody(true);
    return this.span({ type: 'HatDecl', event, body, loc: tok }, open, close);
  }

  parseProperty(): Node {
    const tok = this.peek();
    const key = this.expectIdent();
    this.expect(':');
    let value;
    if (this.atPunct('{')) {
      value = this.parseStringMap();
    } else {
      value = this.parseExpression();
    }
    this.expect(';');
    return { type: 'PropertyDecl', key, value, loc: tok };
  }

  parseStringMap(): Array<{ key: string; value: string; loc: Token }> {
    this.expect('{');
    const map = [];
    while (!this.atPunct('}')) {
      const keyTok = this.peek();
      let key;
      if (keyTok.type === 'ident') key = this.next().value;
      else if (keyTok.type === 'string') key = this.next().value;
      else this.fail(`Expected a costume/sound name but found ${this.describe(keyTok)}`);
      this.expect(':');
      const valTok = this.expectType('string', 'an asset path string');
      map.push({ key, value: valTok.value, loc: keyTok });
      if (!this.eat(',')) break;
    }
    this.expect('}');
    return map;
  }

  // ------------------------------------------------------------ statements

  parseIf(): Node {
    const tok = this.expect('if');
    let cond;
    if (this.eat('(')) {
      cond = this.parseExpression();
      this.expect(')');
    } else {
      cond = this.parseExpression();
    }
    const then = this.parseBlockBody(true);
    let elseBody = null;
    let elseOpen = null;
    let elseClose = null;
    if (this.atIdent('else')) {
      this.next();
      if (this.atIdent('if')) {
        elseBody = [this.parseIf()];
      } else {
        ({ body: elseBody, open: elseOpen, close: elseClose } = this.parseBlockBody(true));
      }
    }
    return this.span(
      { type: 'If', cond, then: then.body, else: elseBody, loc: tok },
      then.open,
      then.close,
      elseOpen,
      elseClose,
    );
  }

  parseRepeat(): Node {
    const tok = this.expect('repeat');
    let count;
    if (this.eat('(')) {
      count = this.parseExpression();
      this.expect(')');
    } else {
      count = this.parseExpression();
    }
    const { body, open, close } = this.parseBlockBody(true);
    return this.span({ type: 'Repeat', count, body, loc: tok }, open, close);
  }

  parseWhile(): Node {
    const tok = this.expect('while');
    let cond;
    if (this.eat('(')) {
      cond = this.parseExpression();
      this.expect(')');
    } else {
      cond = this.parseExpression();
    }
    const { body, open, close } = this.parseBlockBody(true);
    return this.span({ type: 'While', cond, body, loc: tok }, open, close);
  }

  parseForever(): Node {
    const tok = this.expect('forever');
    const { body, open, close } = this.parseBlockBody(true);
    return this.span({ type: 'Forever', body, loc: tok }, open, close);
  }

  parseReturn(): Node {
    const tok = this.expect('return');
    let value = null;
    if (!this.atPunct(';')) value = this.parseExpression();
    this.expect(';');
    return { type: 'Return', value, loc: tok };
  }

  parseSimpleStatement(): Node {
    const tok = this.peek();
    const name = this.parseQualifiedName();
    let target = this.qualifiedExpression(name);
    const beforePostfix = target;
    if (this.atPunct('[')) target = this.parsePostfix(target);

    // Assignment to a variable or a JSON path.
    if (this.peek().type === 'punct' && ASSIGN_OPS.has(this.peek().value)) {
      const op = this.next().value;
      const value = this.parseExpression();
      this.expect(';');
      return {
        type: 'Assign',
        name: target.type === 'Identifier' ? target.name : null,
        target,
        op,
        value,
        loc: tok,
      };
    }

    if (target !== beforePostfix) {
      if (this.atPunct('(')) this.fail('JSON method calls are not supported; use a json.* block or an assignment', tok);
      this.fail('Unexpected JSON path; expected an assignment or delete statement', tok);
    }

    let args: Node[] = [];
    if (this.eat('(')) {
      args = this.parseExpressionList(')');
      this.expect(')');
    }

    let body = null;
    let bodyOpen = null;
    let bodyClose = null;
    let elseBody = null;
    let elseOpen = null;
    let elseClose = null;
    if (this.atPunct('{')) {
      ({ body, open: bodyOpen, close: bodyClose } = this.parseBlockBody(true));
      if (this.atIdent('else')) {
        this.next();
        if (this.atIdent('if')) elseBody = [this.parseIf()];
        else {
          ({ body: elseBody, open: elseOpen, close: elseClose } = this.parseBlockBody(true));
        }
      }
      this.eat(';');
    } else {
      this.expect(';');
    }
    return this.span(
      {
        type: 'BlockCall',
        name: name.name,
        segments: name.segments,
        args,
        body,
        else: elseBody,
        loc: tok,
      },
      bodyOpen,
      bodyClose,
      elseOpen,
      elseClose,
    );
  }

  parseCallOrIdentifier(): any {
    const name = this.parseQualifiedName();
    if (this.eat('(')) {
      const args = this.parseExpressionList(')');
      this.expect(')');
      return { name: name.name, segments: name.segments, args };
    }
    return { name: name.name, segments: name.segments, args: [] };
  }

  parseQualifiedName(): {
    name: string;
    segments: string[];
    tokens: Token[];
    loc: Token;
  } {
    const tok = this.peek();
    const first = this.expectIdent();
    const tokens: Token[] = [tok];
    const segments = [first];
    while (this.atPunct('.') && this.peek(1).type === 'ident') {
      this.next();
      const part = this.next();
      tokens.push(part);
      segments.push(part.value);
    }
    return { name: segments.join('.'), segments, tokens, loc: tok };
  }

  /** Turn a dotted name into a chain of member accesses. */
  qualifiedExpression(name: { segments: string[]; tokens?: Token[]; loc: Token }): Node {
    const first = name.segments[0] as string;
    let node: Node = {
      type: 'Identifier',
      name: first,
      segments: [first],
      loc: name.tokens?.[0] ?? name.loc,
    };
    for (let index = 1; index < name.segments.length; index += 1) {
      node = {
        type: 'Member',
        object: node,
        property: name.segments[index],
        loc: name.tokens?.[index] ?? name.loc,
      };
    }
    return node;
  }

  /**
   * Postfix member and index access, as in `state.list("items").length` or
   * `player.tags[1]`. Qualified identifiers already absorb their leading
   * dotted segments while they are parsed.
   */
  parsePostfix(expression: any): Node {
    let node = expression;
    for (;;) {
      if (this.atPunct('.') && this.peek(1).type === 'ident') {
        this.next();
        const property = this.next();
        node = {
          type: 'Member',
          object: node,
          property: property.value,
          loc: property,
        };
      } else if (this.atPunct('[')) {
        const tok = this.next();
        const index = this.parseExpression();
        this.expect(']');
        node = { type: 'Index', object: node, index, loc: tok };
      } else {
        break;
      }
    }
    return node;
  }

  parseDelete(): Node {
    const tok = this.expect('delete');
    const name = this.parseQualifiedName();
    let target = this.qualifiedExpression(name);
    if (this.atPunct('[')) target = this.parsePostfix(target);
    if (target.type === 'Identifier') this.fail('delete needs a JSON key or array position', tok);
    this.expect(';');
    return { type: 'Delete', target, loc: tok };
  }

  parseObjectLiteral(): Node {
    const tok = this.expect('{');
    const entries = [];
    while (!this.atPunct('}')) {
      if (this.peek().type === 'eof') this.fail('Unterminated object literal; expected "}"');
      const keyTok = this.peek();
      let key;
      if (keyTok.type === 'ident' || keyTok.type === 'string') {
        key = this.next().value;
      } else {
        this.fail(`Expected a JSON object key but found ${this.describe(keyTok)}`, keyTok);
      }
      this.expect(':');
      const value = this.parseExpression();
      entries.push({ key, keyLoc: keyTok, value });
      if (!this.eat(',')) break;
      if (this.atPunct('}')) break;
    }
    this.expect('}');
    return { type: 'ObjectLiteral', entries, loc: tok };
  }

  parseExpressionList(closing: string): Node[] {
    const list: Node[] = [];
    if (this.atPunct(closing)) return list;
    list.push(this.parseExpression());
    while (this.eat(',')) {
      if (this.atPunct(closing)) break; // tolerate trailing comma
      list.push(this.parseExpression());
    }
    return list;
  }

  // ----------------------------------------------------------- expressions

  parseExpression(): Node {
    return this.parseOr();
  }

  parseOr(): Node {
    let left = this.parseDefault();
    while (this.atIdent('or') || this.atPunct('||')) {
      this.next();
      const right = this.parseDefault();
      left = { type: 'Binary', op: 'or', left, right, loc: left.loc };
    }
    return left;
  }

  /** `left ?? right`, tighter than `or` and looser than `and`. */
  parseDefault(): Node {
    let left = this.parseAnd();
    while (this.atPunct('??')) {
      this.next();
      const right = this.parseAnd();
      left = { type: 'Binary', op: '??', left, right, loc: left.loc };
    }
    return left;
  }

  parseAnd(): Node {
    let left = this.parseNot();
    while (this.atIdent('and') || this.atPunct('&&')) {
      this.next();
      const right = this.parseNot();
      left = { type: 'Binary', op: 'and', left, right, loc: left.loc };
    }
    return left;
  }

  parseNot(): Node {
    if (this.atIdent('not') || this.atPunct('!')) {
      const tok = this.next();
      const operand = this.parseNot();
      return { type: 'Unary', op: 'not', operand, loc: tok };
    }
    return this.parseComparison();
  }

  parseComparison(): Node {
    let left = this.parseAdditive();
    while (this.peek().type === 'punct' && ['==', '!=', '<', '<=', '>', '>='].includes(this.peek().value)) {
      const op = this.next().value;
      const right = this.parseAdditive();
      left = { type: 'Binary', op, left, right, loc: left.loc };
    }
    return left;
  }

  parseAdditive(): Node {
    let left = this.parseMultiplicative();
    while (this.peek().type === 'punct' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.next().value;
      const right = this.parseMultiplicative();
      left = { type: 'Binary', op, left, right, loc: left.loc };
    }
    return left;
  }

  parseMultiplicative(): Node {
    let left = this.parseUnary();
    while (this.peek().type === 'punct' && ['*', '/', '%'].includes(this.peek().value)) {
      const op = this.next().value;
      const right = this.parseUnary();
      left = { type: 'Binary', op, left, right, loc: left.loc };
    }
    return left;
  }

  parseUnary(): Node {
    if (this.atPunct('-')) {
      const tok = this.next();
      const operand = this.parseUnary();
      if (operand.type === 'Number') {
        return { type: 'Number', value: -operand.value, loc: tok };
      }
      return { type: 'Unary', op: '-', operand, loc: tok };
    }
    if (this.atPunct('+')) {
      this.next();
      return this.parseUnary();
    }
    return this.parsePrimary();
  }

  parsePrimary(): Node {
    const tok = this.peek();

    if (tok.type === 'number') {
      this.next();
      return { type: 'Number', value: Number(tok.value), loc: tok };
    }
    if (tok.type === 'string') {
      this.next();
      return { type: 'String', value: tok.value, loc: tok };
    }
    if (tok.type === 'punct' && tok.value === '{') {
      return this.parsePostfix(this.parseObjectLiteral());
    }
    if (tok.type === 'punct' && tok.value === '(') {
      this.next();
      const expr = this.parseExpression();
      this.expect(')');
      return this.parsePostfix(expr);
    }
    if (tok.type === 'punct' && tok.value === '[') {
      this.next();
      const items = this.parseExpressionList(']');
      this.expect(']');
      return this.parsePostfix({ type: 'ArrayLiteral', items, loc: tok });
    }
    if (tok.type === 'ident') {
      if (tok.value === 'true' || tok.value === 'false') {
        this.next();
        return { type: 'Boolean', value: tok.value === 'true', loc: tok };
      }
      if (tok.value === 'null') {
        this.next();
        return { type: 'Null', loc: tok };
      }
      const name = this.parseQualifiedName();
      if (this.eat('(')) {
        const args = this.parseExpressionList(')');
        this.expect(')');
        return this.parsePostfix({
          type: 'Call',
          name: name.name,
          segments: name.segments,
          args,
          loc: tok,
        });
      }
      return this.parsePostfix(this.qualifiedExpression(name));
    }

    this.fail(`Unexpected ${this.describe(tok)} in expression`);
  }
}

/**
 * Parse a Triflare Fx source string into an AST.
 */
export function parse(source: string, file = '<input>'): Node {
  const { tokens, comments } = tokenizeWithComments(source, file);
  const parser = new Parser(tokens, source, file);
  const ast = parser.parse();
  attachComments(ast, comments, tokens, parser.spans);
  return ast;
}

/**
 * Parse an existing token stream. Keeping the caller's tokens lets tools such
 * as the formatter match AST locations back to tokens without re-lexing.
 */
export function parseTokens(tokens: Token[], source: string, file = '<input>'): Node {
  return new Parser(tokens, source, file).parse();
}
