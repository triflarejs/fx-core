/**
 * Triflare Fx lexer.
 *
 * Produces a flat list of tokens with 1-based line/column information so that
 * downstream errors can point at the exact source location.
 */
import { LexError } from './errors.js';
import type { Comment, Token, TokenType, TokenizeResult } from './types.js';

const PUNCTUATION = [
  // longest first so that greedy matching works
  '+=',
  '-=',
  '*=',
  '/=',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  ',',
  ';',
  ':',
  '.',
  '=',
  '<',
  '>',
  '+',
  '-',
  '*',
  '/',
  '%',
  '!',
];

const isIdentStart = (ch: string) => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
const isDigit = (ch: string) => ch >= '0' && ch <= '9';

/**
 * Tokenize a Triflare Fx source string and record its comments.
 *
 * Comments stay out of the token stream, but the formatter needs them to put
 * source comments back into a canonical layout. `after` is the index of the
 * next token, so a comment can be re-attached between tokens even after the
 * whitespace around it changes.
 */
export function tokenizeWithComments(source: string, file = '<input>'): TokenizeResult {
  const tokens: Token[] = [];
  const comments: Comment[] = [];
  let i = 0;
  let line = 1;
  let column = 1;

  const push = (type: TokenType, value: string, startLine: number, startColumn: number) => {
    tokens.push({ type, value, line: startLine, column: startColumn, file });
  };

  const fail = (message: string, startLine = line, startColumn = column): never => {
    throw new LexError(message, {
      file,
      line: startLine,
      column: startColumn,
      source,
    });
  };

  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (source[i] === '\n') {
        line++;
        column = 1;
      } else {
        column++;
      }
      i++;
    }
  };

  while (i < source.length) {
    const ch = source[i];

    // --- whitespace -----------------------------------------------------
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }

    // --- comments -------------------------------------------------------
    if (ch === '/' && source[i + 1] === '/') {
      const startIndex = i;
      const startLine = line;
      const startColumn = column;
      while (i < source.length && source[i] !== '\n') advance();
      comments.push({
        text: source.slice(startIndex, i),
        line: startLine,
        column: startColumn,
        after: tokens.length,
      });
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const startIndex = i;
      const startLine = line;
      const startColumn = column;
      advance(2);
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) advance();
      if (i >= source.length) fail('Unterminated block comment', startLine, startColumn);
      advance(2);
      comments.push({
        text: source.slice(startIndex, i),
        line: startLine,
        column: startColumn,
        after: tokens.length,
      });
      continue;
    }

    const startLine = line;
    const startColumn = column;

    // --- strings --------------------------------------------------------
    if (ch === '"' || ch === "'") {
      const quote = ch;
      advance();
      let out = '';
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          const next = source[i + 1];
          const escapes: Record<string, string> = {
            n: '\n',
            t: '\t',
            r: '\r',
            '"': '"',
            "'": "'",
            '\\': '\\',
          };
          if (next in escapes) {
            out += escapes[next] as string;
            advance(2);
          } else {
            out += next ?? '';
            advance(2);
          }
        } else {
          out += source[i];
          advance();
        }
      }
      if (i >= source.length) fail('Unterminated string literal', startLine, startColumn);
      advance(); // closing quote
      push('string', out, startLine, startColumn);
      continue;
    }

    // --- numbers --------------------------------------------------------
    if (isDigit(ch) || (ch === '.' && isDigit(source[i + 1]))) {
      let out = '';
      while (i < source.length && (isDigit(source[i]) || source[i] === '.')) {
        out += source[i];
        advance();
      }
      if (i < source.length && /[eE]/.test(source[i])) {
        out += source[i];
        advance();
        if (source[i] === '+' || source[i] === '-') {
          out += source[i];
          advance();
        }
        while (i < source.length && isDigit(source[i])) {
          out += source[i];
          advance();
        }
      }
      push('number', out, startLine, startColumn);
      continue;
    }

    // --- identifiers ----------------------------------------------------
    if (isIdentStart(ch)) {
      let out = '';
      while (i < source.length && isIdentPart(source[i])) {
        out += source[i];
        advance();
      }
      push('ident', out, startLine, startColumn);
      continue;
    }

    // --- punctuation ----------------------------------------------------
    const punct = PUNCTUATION.find((p) => source.startsWith(p, i));
    if (punct) {
      advance(punct.length);
      push('punct', punct, startLine, startColumn);
      continue;
    }

    fail(`Unexpected character ${JSON.stringify(ch)}`, startLine, startColumn);
  }

  push('eof', '', line, column);
  return { tokens, comments };
}

/**
 * Tokenize a Triflare Fx source string.
 */
export function tokenize(source: string, file = '<input>'): Token[] {
  return tokenizeWithComments(source, file).tokens;
}
