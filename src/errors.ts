/**
 * Shared error types and a small diagnostic formatter for Triflare Fx.
 */
import type { ErrorInfo } from './types.js';

export class FxError extends Error {
  line?: number;
  column?: number;
  file?: string;
  source?: string;

  constructor(message: string, info: ErrorInfo = {}) {
    super(message);
    this.name = 'FxError';
    this.line = info.line;
    this.column = info.column;
    this.file = info.file;
    this.source = info.source;
  }

  /** Human readable, single/multi-line diagnostic with a source caret. */
  format(): string {
    const where = this.file ? `${this.file}` : '<input>';
    const loc = this.line != null ? `${where}:${this.line}:${this.column ?? 0}` : where;
    const head = `${this.name}: ${this.message}\n  --> ${loc}`;
    if (this.source && this.line != null) {
      const lines = this.source.split(/\r?\n/);
      const text = lines[this.line - 1];
      if (text != null) {
        const caret = ' '.repeat(Math.max(0, (this.column ?? 1) - 1)) + '^';
        return `${head}\n${this.line} | ${text}\n${' '.repeat(String(this.line).length)} | ${caret}`;
      }
    }
    return head;
  }
}

export class LexError extends FxError {
  constructor(message: string, info?: ErrorInfo) {
    super(message, info);
    this.name = 'LexError';
  }
}

export class ParseError extends FxError {
  constructor(message: string, info?: ErrorInfo) {
    super(message, info);
    this.name = 'ParseError';
  }
}

export class CompileError extends FxError {
  constructor(message: string, info?: ErrorInfo) {
    super(message, info);
    this.name = 'CompileError';
  }
}

export class FeatureError extends FxError {
  constructor(message: string, info?: ErrorInfo) {
    super(message, info);
    this.name = 'FeatureError';
  }
}
