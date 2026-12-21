/**
 * Prompt input normalization for tests and runs.
 *
 * A prompt source can be a callback, a fixed string, a list of answers
 * consumed in order, or a map from question text to answer. Tests without a
 * prompt source answer with an empty string.
 */
import type { PromptInput } from './runtime/options.js';

export type PromptHandler = (message: string) => string | Promise<string>;

/** Turn a `PromptInput` into a callback, or null when none was supplied. */
export function normalizePromptInput(input?: PromptInput | null): PromptHandler | null {
  if (input == null) return null;
  if (typeof input === 'function') return input;
  if (typeof input === 'string') return () => input;
  if (Array.isArray(input)) {
    const answers = [...input];
    let index = 0;
    return () => {
      if (index >= answers.length) return '';
      const value = answers[index];
      index += 1;
      return String(value ?? '');
    };
  }
  if (typeof input === 'object') {
    const map = input as Record<string, unknown>;
    return (message: string) => {
      if (Object.hasOwn(map, message)) return String(map[message] ?? '');
      if (Object.hasOwn(map, '*')) return String(map['*'] ?? '');
      return '';
    };
  }
  return () => String(input);
}
