/** Host/port, URL and IP address helpers for endpoint grants and adapters. */
import { EndpointError } from './types.js';

export interface HostPort {
  host: string;
  port: number;
}

export function normalizeHost(host: string): string {
  let value = String(host ?? '')
    .trim()
    .toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  return value;
}

export function formatHostPort(host: string, port: number): string {
  const normalized = normalizeHost(host);
  return normalized.includes(':') ? `[${normalized}]:${port}` : `${normalized}:${port}`;
}

/** Parse `host:port` or `[ipv6]:port`. A leading scheme is not accepted. */
export function parseHostPort(text: unknown, options: { allowWildcard?: boolean } = {}): HostPort {
  const raw = String(text ?? '').trim();
  let host: string;
  let portText: string;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0 || raw[end + 1] !== ':') throw new EndpointError('invalid', 'Expected an address such as host:port');
    host = raw.slice(1, end);
    portText = raw.slice(end + 2);
  } else {
    const split = raw.lastIndexOf(':');
    if (split <= 0) throw new EndpointError('invalid', 'Expected an address such as host:port');
    host = raw.slice(0, split);
    portText = raw.slice(split + 1);
  }
  host = normalizeHost(host);
  if (!host) throw new EndpointError('invalid', 'Address host is missing');
  if (host === '*' && !options.allowWildcard)
    throw new EndpointError('invalid', 'Wildcard addresses are not allowed here');
  if (!/^\d+$/.test(portText)) throw new EndpointError('invalid', 'Address port must be a number');
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new EndpointError('invalid', 'Address port must be between 0 and 65535');
  return { host, port };
}

export function normalizeOriginUrl(text: unknown): URL {
  const raw = String(text ?? '').trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EndpointError('invalid', 'Expected a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new EndpointError('invalid', 'Only http and https URLs are supported');
  if (url.username || url.password) throw new EndpointError('invalid', 'URLs with credentials are not supported');
  return url;
}

export function urlScheme(url: URL): 'http' | 'https' {
  return url.protocol === 'https:' ? 'https' : 'http';
}

export function urlPort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

export function isIpLiteral(host: string): boolean {
  const value = normalizeHost(host);
  if (value.includes(':')) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value);
}

export function isLoopbackHostname(host: string): boolean {
  const value = normalizeHost(host);
  return value === 'localhost' || value.endsWith('.localhost');
}

function parseIpv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const numbers: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    numbers.push(value);
  }
  return numbers;
}

function expandIpv6(address: string): number[] | null {
  const value = normalizeHost(address);
  if (!value.includes(':')) return null;
  const [leftText, rightText] = value.split('::');
  const left = leftText ? leftText.split(':') : [];
  const right = rightText ? rightText.split(':') : [];
  const missing = 8 - left.length - right.length;
  if (value.includes('::') && missing < 1) return null;
  if (!value.includes('::') && left.length !== 8) return null;
  const full = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const group of full) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    groups.push(parseInt(group, 16));
  }
  return groups;
}

export type AddressClass = 'loopback' | 'private' | 'link-local' | 'metadata' | 'unspecified' | 'public';

/** Classify a numeric IP address. Hostnames return null. */
export function classifyAddress(address: string): AddressClass | null {
  let value = normalizeHost(address);
  if (value.startsWith('::ffff:')) value = value.slice(7);
  const ipv4 = parseIpv4(value);
  if (ipv4) {
    const [a, b] = ipv4 as [number, number, number, number];
    if (a === 127) return 'loopback';
    if (a === 0) return 'unspecified';
    if (a === 169 && b === 254) {
      if (ipv4[0] === 169 && ipv4[1] === 254 && ipv4[2] === 169 && ipv4[3] === 254) return 'metadata';
      return 'link-local';
    }
    if (a === 10) return 'private';
    if (a === 172 && b >= 16 && b <= 31) return 'private';
    if (a === 192 && b === 168) return 'private';
    if (a === 100 && b >= 64 && b <= 127) return 'private';
    return 'public';
  }
  const ipv6 = expandIpv6(value);
  if (ipv6) {
    if (ipv6.every((group) => group === 0)) return 'unspecified';
    if (ipv6.slice(0, 7).every((group) => group === 0) && ipv6[7] === 1) return 'loopback';
    const first = ipv6[0] as number;
    if ((first & 0xfe00) === 0xfc00) return 'private';
    if ((first & 0xffc0) === 0xfe80) return 'link-local';
    if ((first & 0xff00) === 0xff00) return 'public';
    return 'public';
  }
  return null;
}

/** True when an address needs an explicit private/development grant. */
export function isNonPublicAddress(address: string): boolean {
  const kind = classifyAddress(address);
  return kind !== null && kind !== 'public';
}

/** Match a host pattern used by raw network grants. */
export function matchesHostPattern(pattern: string, host: string): boolean {
  const normalizedPattern = normalizeHost(pattern);
  const normalizedHost = normalizeHost(host);
  if (normalizedPattern === '*') return true;
  if (normalizedPattern.startsWith('*.')) {
    const suffix = normalizedPattern.slice(1);
    return normalizedHost.endsWith(suffix) && normalizedHost.length > suffix.length;
  }
  return normalizedPattern === normalizedHost;
}
