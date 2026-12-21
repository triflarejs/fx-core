/**
 * Host-agnostic run endpoint contract.
 *
 * Endpoint work is split between a client that runs with the VM and a broker
 * that runs in the trusted host. This module has no host imports so it can be
 * shared by Node, browser and test code.
 */

export type EndpointResultCode = 'denied' | 'unsupported' | 'invalid' | 'timeout' | 'closed' | 'limit' | 'unavailable';

export interface EndpointResultError {
  code: EndpointResultCode;
  message: string;
}

export type EndpointResult<T = unknown> = { ok: true; value: T } | { ok: false; error: EndpointResultError };

/** Error an adapter can throw to pick a specific result code. */
export class EndpointError extends Error {
  code: EndpointResultCode;

  constructor(code: EndpointResultCode, message: string) {
    super(message);
    this.name = 'EndpointError';
    this.code = code;
  }
}

export type EndpointEncoding = 'utf8' | 'base64';
export type EndpointHeaders = Record<string, string | string[]>;

export interface EndpointLimits {
  maxHeaderBytes: number;
  maxHttpHeaders: number;
  maxRequestBodyBytes: number;
  maxResponseBodyBytes: number;
  maxConnections: number;
  maxQueuedRequests: number;
  maxReadBytes: number;
  maxWriteBytes: number;
  maxSocketBytes: number;
  maxFileBytes: number;
  maxListEntries: number;
  maxHostPayloadBytes: number;
  hostTimeoutMs: number;
  httpTimeoutMs: number;
  maxSessionResources: number;
}

export const DEFAULT_ENDPOINT_LIMITS: EndpointLimits = {
  maxHeaderBytes: 16384,
  maxHttpHeaders: 100,
  maxRequestBodyBytes: 1048576,
  maxResponseBodyBytes: 1048576,
  maxConnections: 64,
  maxQueuedRequests: 16,
  maxReadBytes: 65536,
  maxWriteBytes: 1048576,
  maxSocketBytes: 16777216,
  maxFileBytes: 8388608,
  maxListEntries: 1000,
  maxHostPayloadBytes: 65536,
  hostTimeoutMs: 5000,
  httpTimeoutMs: 30000,
  maxSessionResources: 128,
};

export interface HttpFetchGrant {
  origin: string;
  methods?: string[];
  pathPrefix?: string;
  allowPrivate?: boolean;
}

export interface NetConnectGrant {
  scheme?: 'tcp' | 'tls';
  host: string;
  ports: number[];
  allowPrivate?: boolean;
}

export interface EndpointGrants {
  httpListen?: string[];
  netListen?: string[];
  httpFetch?: Array<string | HttpFetchGrant>;
  netConnect?: Array<string | NetConnectGrant>;
  fs?: Record<string, Array<'read' | 'write'>>;
  host?: Record<string, string[]>;
}

export interface NormalizedHttpFetchGrant {
  scheme: 'http' | 'https';
  host: string;
  port: number;
  methods: string[] | null;
  pathPrefix: string | null;
  allowPrivate: boolean;
}

export interface NormalizedNetConnectGrant {
  scheme: 'tcp' | 'tls';
  host: string;
  ports: number[];
  allowPrivate: boolean;
}

export interface NormalizedEndpointGrants {
  httpListen: string[];
  netListen: string[];
  httpFetch: NormalizedHttpFetchGrant[];
  netConnect: NormalizedNetConnectGrant[];
  fs: Record<string, Array<'read' | 'write'>>;
  host: Record<string, string[]>;
}

export interface EndpointPolicy {
  grants: NormalizedEndpointGrants;
  limits: EndpointLimits;
}

export interface EndpointPolicyInput {
  grants?: EndpointGrants;
  limits?: Partial<EndpointLimits>;
}

export interface EndpointState {
  open: number;
  active: number;
  draining: boolean;
  stopped: boolean;
}

export interface HttpRequestInfo {
  method: string;
  url: string;
  path: string;
  headers: EndpointHeaders;
  remoteAddress: string;
}

export interface HttpFetchResult {
  status: number;
  headers: EndpointHeaders;
  url: string;
  body: Uint8Array;
}

export interface EndpointFileEntry {
  path: string;
  name: string;
  type: 'file' | 'directory';
  size: number;
}

export interface EndpointFileStat {
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
}

export interface EndpointAdapterCallbacks {
  /** The adapter closed a resource on its own (for example, the peer closed). */
  onResourceClosed(adapterId: string): void;
  /** Report an asynchronous endpoint problem such as a 413 or queue limit. */
  reportError(operation: string, code: EndpointResultCode, message: string): void;
}

export interface EndpointAdapterSessionContext {
  sessionId: string;
  limits: EndpointLimits;
  callbacks: EndpointAdapterCallbacks;
}

export interface EndpointAdapterCallContext {
  sessionId: string;
  limits: EndpointLimits;
  signal: AbortSignal;
  callbacks: EndpointAdapterCallbacks;
  /** Re-check a fetch URL, including redirects. Throws EndpointError. */
  checkFetch(url: string, method: string): { allowPrivate: boolean };
}

/**
 * Host-side operations. Every method is optional: a host that lacks one
 * returns `unsupported` from the matching block.
 */
export interface EndpointHostAdapter {
  openSession?(ctx: EndpointAdapterSessionContext): void | Promise<void>;
  closeSession?(ctx: EndpointAdapterSessionContext): void | Promise<void>;
  drainSession?(ctx: EndpointAdapterSessionContext, timeoutMs: number): Promise<void>;

  httpListen?(
    args: { host: string; port: number; tls?: string },
    ctx: EndpointAdapterCallContext,
  ): Promise<{ id: string; address: string; port: number; tls: boolean }>;
  httpAccept?(
    args: { server: string; timeoutMs: number },
    ctx: EndpointAdapterCallContext,
  ): Promise<{ id: string; info: HttpRequestInfo; body: Uint8Array } | null>;
  httpRespond?(
    args: {
      request: string;
      status: number;
      headers: EndpointHeaders;
      body: Uint8Array;
      close: boolean;
    },
    ctx: EndpointAdapterCallContext,
  ): Promise<void>;
  httpCancel?(args: { request: string }, ctx: EndpointAdapterCallContext): Promise<void>;
  httpClose?(args: { server: string }, ctx: EndpointAdapterCallContext): Promise<void>;
  httpFetch?(
    args: {
      method: string;
      url: string;
      headers: EndpointHeaders;
      body: Uint8Array | null;
      timeoutMs: number;
    },
    ctx: EndpointAdapterCallContext,
  ): Promise<HttpFetchResult>;

  netListen?(
    args: { host: string; port: number; tls?: string },
    ctx: EndpointAdapterCallContext,
  ): Promise<{ id: string; address: string; port: number; tls: boolean }>;
  netAccept?(
    args: { server: string; timeoutMs: number },
    ctx: EndpointAdapterCallContext,
  ): Promise<{ id: string } | null>;
  netConnect?(
    args: {
      host: string;
      port: number;
      tls: true | string | null;
      allowPrivate: boolean;
    },
    ctx: EndpointAdapterCallContext,
  ): Promise<{ id: string }>;
  netRead?(
    args: { connection: string; maxBytes: number; timeoutMs: number },
    ctx: EndpointAdapterCallContext,
  ): Promise<Uint8Array | null>;
  netWrite?(args: { connection: string; data: Uint8Array }, ctx: EndpointAdapterCallContext): Promise<void>;
  netClose?(args: { connection: string }, ctx: EndpointAdapterCallContext): Promise<void>;
  netCloseServer?(args: { server: string }, ctx: EndpointAdapterCallContext): Promise<void>;

  fsRead?(args: { mount: string; path: string }, ctx: EndpointAdapterCallContext): Promise<Uint8Array>;
  fsWrite?(args: { mount: string; path: string; data: Uint8Array }, ctx: EndpointAdapterCallContext): Promise<void>;
  fsList?(
    args: { mount: string; path: string; maxEntries: number },
    ctx: EndpointAdapterCallContext,
  ): Promise<EndpointFileEntry[]>;
  fsStat?(args: { mount: string; path: string }, ctx: EndpointAdapterCallContext): Promise<EndpointFileStat>;
  fsMkdir?(args: { mount: string; path: string; recursive: boolean }, ctx: EndpointAdapterCallContext): Promise<void>;
  fsRemove?(args: { mount: string; path: string; recursive: boolean }, ctx: EndpointAdapterCallContext): Promise<void>;
  fsRename?(args: { mount: string; from: string; to: string }, ctx: EndpointAdapterCallContext): Promise<void>;

  hostCall?(args: { name: string; method: string; args: unknown }, ctx: EndpointAdapterCallContext): Promise<unknown>;
}

export type RunMode = 'task' | 'service';

export type RunEndReason = 'completed' | 'stopped' | 'lifetime' | 'idle' | 'timeout' | 'error';
