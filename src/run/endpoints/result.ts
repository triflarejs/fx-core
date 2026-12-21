/** Result, encoding and argument helpers for run endpoints. */
import { decodeBase64Bytes, encodeBase64Bytes } from '../../base64.js';
import {
  EndpointError,
  type EndpointEncoding,
  type EndpointHeaders,
  type EndpointResult,
  type EndpointResultCode,
  type EndpointResultError,
} from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function ok<T>(value: T): EndpointResult<T> {
  return { ok: true, value };
}

export function fail(code: EndpointResultCode, message: string): EndpointResult<never> {
  return { ok: false, error: { code, message } };
}

export function errorOf(error: unknown): EndpointError {
  if (error instanceof EndpointError) return error;
  const candidate = error as any;
  if (candidate?.name === 'AbortError') return new EndpointError('closed', 'The endpoint operation was closed');
  if (candidate?.code === 'ETIMEDOUT') return new EndpointError('timeout', 'The endpoint operation timed out');
  if (
    candidate?.code === 'ENOENT' ||
    candidate?.code === 'ENOTDIR' ||
    candidate?.code === 'EISDIR' ||
    candidate?.code === 'EINVAL' ||
    candidate?.code === 'EEXIST' ||
    candidate?.code === 'ENOTEMPTY' ||
    candidate?.code === 'ENAMETOOLONG'
  )
    return new EndpointError('invalid', String(candidate?.message ?? 'invalid endpoint argument'));
  if (candidate?.code === 'EACCES' || candidate?.code === 'EPERM')
    return new EndpointError('denied', 'The endpoint operation was denied');
  return new EndpointError('unavailable', String(candidate?.message ?? 'The endpoint operation failed'));
}

export function resultFromError(error: unknown, operation: string): EndpointResult<never> {
  const mapped = errorOf(error);
  const message = mapped.message || `${operation} failed`;
  return fail(mapped.code, message);
}

export function parseEncoding(value: unknown, fallback: EndpointEncoding = 'utf8'): EndpointEncoding {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).toLowerCase();
  if (text === 'utf8' || text === 'utf-8') return 'utf8';
  if (text === 'base64') return 'base64';
  throw new EndpointError('invalid', `Unknown encoding ${JSON.stringify(String(value))}; use "utf8" or "base64"`);
}

export function encodeBytes(bytes: Uint8Array, encoding: EndpointEncoding): string {
  if (encoding === 'base64') return encodeBase64Bytes(bytes);
  return decoder.decode(bytes);
}

export function decodeText(text: unknown, encoding: EndpointEncoding): Uint8Array {
  const value = String(text ?? '');
  if (encoding === 'base64') {
    try {
      return decodeBase64Bytes(value);
    } catch {
      throw new EndpointError('invalid', 'The base64 data is not valid');
    }
  }
  return encoder.encode(value);
}

export function parseJson(text: unknown, fallback?: string): any {
  const value = text === undefined || text === null || text === '' ? (fallback ?? '') : String(text);
  if (value === '' && fallback !== undefined) return JSON.parse(fallback);
  try {
    return JSON.parse(value);
  } catch {
    throw new EndpointError('invalid', 'Expected valid JSON text');
  }
}

export function parseJsonObject(text: unknown, name: string, fallback = '{}'): Record<string, any> {
  const value = text === undefined || text === null || text === '' ? fallback : String(text);
  if (value.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new EndpointError('invalid', `${name} must be valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new EndpointError('invalid', `${name} must be a JSON object`);
  return parsed as Record<string, any>;
}

export function parseHeaders(text: unknown, name = 'headers'): EndpointHeaders {
  const raw = parseJsonObject(text, name, '{}');
  const headers: EndpointHeaders = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key.trim()) throw new EndpointError('invalid', `${name} has an empty header name`);
    if (Array.isArray(value)) {
      headers[key] = value.map((item) => String(item));
    } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      headers[key] = String(value);
    } else {
      throw new EndpointError('invalid', `${name} header ${JSON.stringify(key)} must be a string or string array`);
    }
  }
  return headers;
}

export function headerBytes(headers: EndpointHeaders): number {
  let total = 0;
  for (const [key, value] of Object.entries(headers)) {
    total += encoder.encode(key).length + 2;
    if (Array.isArray(value)) {
      for (const item of value) total += encoder.encode(String(item)).length + 2;
    } else {
      total += encoder.encode(String(value)).length + 2;
    }
  }
  return total;
}

export function headerCount(headers: EndpointHeaders): number {
  return Object.keys(headers).length;
}

export function checkHeaders(headers: EndpointHeaders, maxHeaders: number, maxBytes: number): void {
  if (headerCount(headers) > maxHeaders) throw new EndpointError('limit', 'Too many headers');
  if (headerBytes(headers) > maxBytes) throw new EndpointError('limit', 'Headers are too large');
}

export function toNumber(
  value: unknown,
  name: string,
  options: { min?: number; max?: number; integer?: boolean } = {},
): number {
  const number = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(number)) throw new EndpointError('invalid', `${name} must be a number`);
  if (options.integer && !Number.isInteger(number)) throw new EndpointError('invalid', `${name} must be an integer`);
  if (options.min !== undefined && number < options.min)
    throw new EndpointError('invalid', `${name} must be at least ${options.min}`);
  if (options.max !== undefined && number > options.max)
    throw new EndpointError('invalid', `${name} must be at most ${options.max}`);
  return number;
}

export function toStringArg(value: unknown, name: string): string {
  if (value === undefined || value === null) throw new EndpointError('invalid', `${name} is required`);
  return String(value);
}

export function isUnknownHandleError(result: EndpointResult<any>): result is { ok: false; error: EndpointResultError } {
  return !result.ok && result.error.code === 'invalid';
}

export function serializeError(error: EndpointResultError): string {
  return `${error.code}: ${error.message}`;
}

export function toJsonResult(result: EndpointResult<any>): string {
  return JSON.stringify(result);
}
