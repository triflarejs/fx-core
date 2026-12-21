/** Endpoint policy normalization and grant matching. */
import {
  formatHostPort,
  matchesHostPattern,
  normalizeHost,
  normalizeOriginUrl,
  parseHostPort,
  urlPort,
  urlScheme,
} from './address.js';
import { parseEncoding, parseJsonObject, parseJson } from './result.js';
import {
  DEFAULT_ENDPOINT_LIMITS,
  EndpointError,
  type EndpointPolicy,
  type EndpointPolicyInput,
  type EndpointResultError,
  type NormalizedEndpointGrants,
  type NormalizedHttpFetchGrant,
  type NormalizedNetConnectGrant,
} from './types.js';

function policyError(message: string): Error {
  return new Error(`Invalid endpoint policy: ${message}`);
}

function normalizeListenGrants(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw policyError(`${name} must be an array of "host:port" strings`);
  return value.map((entry) => {
    if (typeof entry !== 'string') throw policyError(`${name} entries must be strings`);
    const { host, port } = parseHostPort(entry, { allowWildcard: true });
    return formatHostPort(host, port);
  });
}

function normalizeMethodList(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.length === 0)
    throw policyError(`${name} must be a non-empty array of HTTP methods`);
  return value.map((method) => {
    if (typeof method !== 'string' || !/^[A-Za-z]+$/.test(method.trim()))
      throw policyError(`${name} entries must be HTTP method names`);
    return method.trim().toUpperCase();
  });
}

function normalizeHttpFetchGrant(entry: unknown, name: string): NormalizedHttpFetchGrant {
  let originText: string;
  let methods: string[] | null = null;
  let pathPrefix: string | null = null;
  let allowPrivate = false;
  if (typeof entry === 'string') {
    originText = entry;
  } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const raw = entry as Record<string, unknown>;
    if (typeof raw.origin !== 'string') throw policyError(`${name} object needs an origin string`);
    originText = raw.origin;
    if (raw.methods !== undefined) methods = normalizeMethodList(raw.methods, `${name}.methods`);
    if (raw.pathPrefix !== undefined) {
      if (typeof raw.pathPrefix !== 'string' || !raw.pathPrefix.startsWith('/'))
        throw policyError(`${name}.pathPrefix must start with "/"`);
      pathPrefix = raw.pathPrefix;
    }
    if (raw.allowPrivate !== undefined) {
      if (typeof raw.allowPrivate !== 'boolean') throw policyError(`${name}.allowPrivate must be true or false`);
      allowPrivate = raw.allowPrivate;
    }
  } else {
    throw policyError(`${name} entries must be origin strings or objects`);
  }
  const url = normalizeOriginUrl(originText);
  if (pathPrefix === null && url.pathname && url.pathname !== '/') pathPrefix = url.pathname;
  return {
    scheme: urlScheme(url),
    host: normalizeHost(url.hostname),
    port: urlPort(url),
    methods,
    pathPrefix,
    allowPrivate,
  };
}

function normalizeNetConnectGrant(entry: unknown, name: string): NormalizedNetConnectGrant {
  if (typeof entry === 'string') {
    let raw = entry.trim();
    let scheme: 'tcp' | 'tls' = 'tcp';
    if (raw.startsWith('tcp://')) raw = raw.slice(6);
    else if (raw.startsWith('tls://')) {
      scheme = 'tls';
      raw = raw.slice(6);
    }
    const { host, port } = parseHostPort(raw, { allowWildcard: true });
    if (port === 0) throw policyError(`${name} needs a port between 1 and 65535`);
    return { scheme, host, ports: [port], allowPrivate: false };
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const raw = entry as Record<string, unknown>;
    const scheme = raw.scheme ?? 'tcp';
    if (scheme !== 'tcp' && scheme !== 'tls') throw policyError(`${name}.scheme must be "tcp" or "tls"`);
    if (typeof raw.host !== 'string' || raw.host.trim() === '') throw policyError(`${name} needs a host`);
    if (!Array.isArray(raw.ports) || raw.ports.length === 0)
      throw policyError(`${name}.ports must be a non-empty array`);
    const ports = raw.ports.map((port) => {
      const value = Number(port);
      if (!Number.isInteger(value) || value < 1 || value > 65535)
        throw policyError(`${name}.ports entries must be 1..65535`);
      return value;
    });
    const allowPrivate = raw.allowPrivate === true;
    if (raw.allowPrivate !== undefined && typeof raw.allowPrivate !== 'boolean')
      throw policyError(`${name}.allowPrivate must be true or false`);
    return {
      scheme,
      host: normalizeHost(String(raw.host)),
      ports,
      allowPrivate,
    };
  }
  throw policyError(`${name} entries must be strings or objects`);
}

function normalizeFsGrants(value: unknown): Record<string, Array<'read' | 'write'>> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw policyError('fs grants must map mount names to access lists');
  const result: Record<string, Array<'read' | 'write'>> = {};
  for (const [mount, access] of Object.entries(value as Record<string, unknown>)) {
    if (!mount.trim()) throw policyError('fs mount names must not be empty');
    if (!Array.isArray(access)) throw policyError(`fs.${mount} must be an array of "read" or "write"`);
    const modes: Array<'read' | 'write'> = [];
    for (const mode of access) {
      if (mode !== 'read' && mode !== 'write') throw policyError(`fs.${mount} entries must be "read" or "write"`);
      if (!modes.includes(mode)) modes.push(mode);
    }
    result[mount] = modes;
  }
  return result;
}

function normalizeHostGrants(value: unknown): Record<string, string[]> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw policyError('host grants must map endpoint names to method lists');
  const result: Record<string, string[]> = {};
  for (const [name, methods] of Object.entries(value as Record<string, unknown>)) {
    if (!name.trim()) throw policyError('host endpoint names must not be empty');
    if (!Array.isArray(methods) || methods.length === 0)
      throw policyError(`host.${name} must be a non-empty array of methods`);
    result[name] = methods.map((method) => {
      if (typeof method !== 'string' || method.trim() === '')
        throw policyError(`host.${name} methods must be non-empty strings`);
      return method.trim();
    });
  }
  return result;
}

export function normalizeEndpointPolicy(input: EndpointPolicyInput = {}): EndpointPolicy {
  if (!input || typeof input !== 'object') throw policyError('policy must be an object');
  if (input.grants !== undefined && input.grants !== null) {
    if (typeof input.grants !== 'object' || Array.isArray(input.grants)) throw policyError('grants must be an object');
  }
  const rawGrants = (input.grants ?? {}) as Record<string, unknown>;
  const allowed = new Set(['httpListen', 'netListen', 'httpFetch', 'netConnect', 'fs', 'host']);
  for (const key of Object.keys(rawGrants)) {
    if (!allowed.has(key)) throw policyError(`unknown grant key ${JSON.stringify(key)}`);
  }
  const grants: NormalizedEndpointGrants = {
    httpListen: normalizeListenGrants(rawGrants.httpListen, 'httpListen'),
    netListen: normalizeListenGrants(rawGrants.netListen, 'netListen'),
    httpFetch: [],
    netConnect: [],
    fs: normalizeFsGrants(rawGrants.fs),
    host: normalizeHostGrants(rawGrants.host),
  };
  if (rawGrants.httpFetch !== undefined) {
    if (!Array.isArray(rawGrants.httpFetch)) throw policyError('httpFetch must be an array');
    grants.httpFetch = rawGrants.httpFetch.map((entry, index) => normalizeHttpFetchGrant(entry, `httpFetch[${index}]`));
  }
  if (rawGrants.netConnect !== undefined) {
    if (!Array.isArray(rawGrants.netConnect)) throw policyError('netConnect must be an array');
    grants.netConnect = rawGrants.netConnect.map((entry, index) =>
      normalizeNetConnectGrant(entry, `netConnect[${index}]`),
    );
  }

  const limits = { ...DEFAULT_ENDPOINT_LIMITS };
  if (input.limits !== undefined && input.limits !== null) {
    if (typeof input.limits !== 'object' || Array.isArray(input.limits)) throw policyError('limits must be an object');
    for (const [key, value] of Object.entries(input.limits)) {
      if (!Object.hasOwn(DEFAULT_ENDPOINT_LIMITS, key)) throw policyError(`unknown limit ${JSON.stringify(key)}`);
      const number = Number(value);
      if (!Number.isInteger(number) || number <= 0) throw policyError(`limit ${key} must be a positive integer`);
      (limits as any)[key] = number;
    }
  }
  return { grants, limits };
}

export function matchHttpFetchGrant(
  grants: NormalizedEndpointGrants,
  urlText: unknown,
  methodText: unknown,
): { allowPrivate: boolean } {
  const url = normalizeOriginUrl(urlText);
  const method = String(methodText ?? '')
    .trim()
    .toUpperCase();
  if (!/^[A-Z]+$/.test(method)) throw new EndpointError('invalid', 'HTTP method must be letters');
  const scheme = urlScheme(url);
  const host = normalizeHost(url.hostname);
  const port = urlPort(url);
  const pathname = url.pathname || '/';
  for (const grant of grants.httpFetch) {
    if (grant.scheme !== scheme || grant.host !== host || grant.port !== port) continue;
    if (grant.methods && !grant.methods.includes(method)) continue;
    if (grant.pathPrefix && !pathname.startsWith(grant.pathPrefix)) continue;
    return { allowPrivate: grant.allowPrivate };
  }
  throw new EndpointError('denied', `HTTP request to ${scheme}://${host}:${port} with method ${method} is not granted`);
}

export function matchNetConnectGrant(
  grants: NormalizedEndpointGrants,
  scheme: 'tcp' | 'tls',
  hostText: unknown,
  portValue: unknown,
): { allowPrivate: boolean } {
  const host = normalizeHost(String(hostText ?? ''));
  const port = Number(portValue);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new EndpointError('invalid', 'Expected a host and port');
  for (const grant of grants.netConnect) {
    if (grant.scheme !== scheme) continue;
    if (!matchesHostPattern(grant.host, host)) continue;
    if (!grant.ports.includes(port)) continue;
    return { allowPrivate: grant.allowPrivate };
  }
  throw new EndpointError('denied', `Outbound ${scheme.toUpperCase()} connection to ${host}:${port} is not granted`);
}

function checkListenGrant(list: string[], address: unknown): EndpointResultError | null {
  const { host, port } = parseHostPort(address, { allowWildcard: true });
  for (const grant of list) {
    const parsed = parseHostPort(grant, { allowWildcard: true });
    if (parsed.port !== port) continue;
    if (parsed.host === '*' || parsed.host === host) return null;
  }
  throw new EndpointError('denied', `Listen address ${formatHostPort(host, port)} is not granted`);
}

function parseTlsOption(options: Record<string, any>): string | undefined {
  if (options.tls === undefined || options.tls === null || options.tls === false) return undefined;
  if (typeof options.tls !== 'string' || options.tls.trim() === '')
    throw new EndpointError('invalid', 'The "tls" option must be a credential name');
  return options.tls;
}

function checkFsGrant(
  grants: NormalizedEndpointGrants,
  mount: unknown,
  access: 'read' | 'write',
): EndpointResultError | null {
  const name = String(mount ?? '');
  if (!name) throw new EndpointError('invalid', 'A mount name is required');
  if (name === 'project') {
    if (access === 'write') throw new EndpointError('denied', 'The project mount is read-only');
    return null;
  }
  const modes = grants.fs[name];
  if (!modes || !modes.includes(access))
    throw new EndpointError('denied', `${access} access to mount ${JSON.stringify(name)} is not granted`);
  return null;
}

/** Static policy check for one endpoint operation. */
export function checkPolicyCall(policy: EndpointPolicy, op: string, args: unknown[]): EndpointResultError | null {
  try {
    if (!Array.isArray(args)) args = [];
    switch (op) {
      case '$stop':
      case 'http.accept':
      case 'http.info':
      case 'http.requestInfo':
      case 'http.body':
      case 'http.respond':
      case 'http.close':
      case 'http.responseInfo':
      case 'http.responseBody':
      case 'http.release':
      case 'net.accept':
      case 'net.info':
      case 'net.read':
      case 'net.write':
      case 'net.close':
      case 'net.closeServer':
        return null;
      case 'http.listen': {
        const options = parseJsonObject(args[1], 'optionsJson');
        parseTlsOption(options);
        return checkListenGrant(policy.grants.httpListen, args[0]);
      }
      case 'net.listen': {
        const options = parseJsonObject(args[1], 'optionsJson');
        parseTlsOption(options);
        return checkListenGrant(policy.grants.netListen, args[0]);
      }
      case 'http.fetch': {
        const { allowPrivate } = matchHttpFetchGrant(policy.grants, args[1], args[0]);
        void allowPrivate;
        parseEncoding(args[4]);
        return null;
      }
      case 'net.connect': {
        const options = parseJsonObject(args[1], 'optionsJson');
        const tls =
          options.tls === undefined || options.tls === null || options.tls === false
            ? null
            : options.tls === true
              ? true
              : typeof options.tls === 'string' && options.tls.trim() !== ''
                ? options.tls
                : (() => {
                    throw new EndpointError('invalid', 'The "tls" option must be true, false, or a credential name');
                  })();
        const { host, port } = parseHostPort(args[0]);
        matchNetConnectGrant(policy.grants, tls ? 'tls' : 'tcp', host, port);
        return null;
      }
      case 'fs.read':
      case 'fs.list':
      case 'fs.stat':
        checkFsGrant(policy.grants, args[0], 'read');
        return null;
      case 'fs.write':
      case 'fs.mkdir':
      case 'fs.remove':
      case 'fs.rename':
        checkFsGrant(policy.grants, args[0], 'write');
        return null;
      case 'host.call': {
        const name = String(args[0] ?? '');
        const method = String(args[1] ?? '');
        if (!name || !method) throw new EndpointError('invalid', 'Endpoint name and method are required');
        parseJson(args[2], '{}');
        const methods = policy.grants.host[name];
        if (!methods || (!methods.includes(method) && !methods.includes('*')))
          throw new EndpointError('denied', `Custom endpoint ${name}.${method} is not granted`);
        return null;
      }
      default:
        throw new EndpointError('invalid', `Unknown endpoint operation ${JSON.stringify(op)}`);
    }
  } catch (error) {
    if (error instanceof EndpointError) return { code: error.code, message: error.message };
    return {
      code: 'invalid',
      message: String((error as any)?.message ?? String(error)),
    };
  }
}
