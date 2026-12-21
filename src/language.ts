/**
 * Fx language modules only: lexer, parser, error types and block catalog.
 *
 * Use this subpath when you only need syntax support (editor tooling, syntax
 * highlighting, diagnostics) and want to keep the bundle small.
 */
export { tokenize, tokenizeWithComments } from './lexer.js';
export { parse, parseTokens } from './parser.js';
export { FxError, LexError, ParseError } from './errors.js';
export * from './catalog.js';
export type * from './types.js';
