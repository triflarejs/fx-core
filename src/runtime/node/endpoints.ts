/**
 * Node endpoint host adapter.
 *
 * Owns sockets, TLS credentials, HTTP framing and host filesystem mounts.
 * The VM child talks to the broker, the broker calls this adapter, and project
 * code never receives a socket, stream or host path.
 */
import * as dns from 'node:dns/promises';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import {
  classifyAddress,
  isIpLiteral,
  isLoopbackHostname,
  isNonPublicAddress,
  normalizeOriginUrl,
  urlPort,
  urlScheme,
} from '../../run/endpoints/address.js';
import {
  EndpointError,
  type EndpointAdapterCallContext,
  type EndpointAdapterCallbacks,
  type EndpointAdapterSessionContext,
  type EndpointFileEntry,
  type EndpointFileStat,
  type EndpointHeaders,
  type EndpointHostAdapter,
  type EndpointLimits,
  type HttpFetchResult,
  type HttpRequestInfo,
} from '../../run/endpoints/types.js';

export interface NodeTlsCredential {
  key?: string;
  cert?: string;
  ca?: string;
  rejectUnauthorized?: boolean;
}

export interface NodeEndpointHostOptions {
  mounts?: Record<string, { path: string } | string>;
  tls?: Record<string, NodeTlsCredential>;
  allowPrivateAddresses?: boolean;
  lookup?: (host: string) => Promise<Array<{ address: string; family?: number }>>;
  custom?: Record<
    string,
    Record<string, (args: unknown, context: { sessionId: string; signal: AbortSignal }) => unknown | Promise<unknown>>
  >;
}

interface ServerState {
  id: string;
  kind: 'http' | 'net';
  server: http.Server | https.Server | net.Server | tls.Server;
  session: NodeSession;
  sockets: Set<net.Socket>;
  closed: boolean;
  queue: RequestState[];
  acceptWaiters: Set<Waiter<RequestState>>;
  netQueue: ConnState[];
  netWaiters: Set<Waiter<ConnState>>;
}

interface RequestState {
  id: string;
  session: NodeSession;
  serverId: string;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  info: HttpRequestInfo;
  body: Buffer;
  accepted: boolean;
  responded: boolean;
  dropped: boolean;
}

interface Waiter<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

interface ConnState {
  id: string;
  session: NodeSession;
  socket: net.Socket | tls.TLSSocket;
  chunks: Buffer[];
  buffered: number;
  ended: boolean;
  closed: boolean;
  error: Error | null;
  waiters: Set<() => void>;
  bytesRead: number;
  bytesWritten: number;
  forceClosed: boolean;
  refill: () => void;
}

interface NodeSession {
  id: string;
  limits: EndpointLimits;
  callbacks: EndpointAdapterCallbacks;
  nextId: number;
  servers: Map<string, ServerState>;
  requests: Map<string, RequestState>;
  connections: Map<string, ConnState>;
  sockets: Set<net.Socket>;
  waiters: Set<() => void>;
  draining: boolean;
  closed: boolean;
}

const SOCKET_BUFFER_LIMIT = 64 * 1024;

let adapterSequence = 1;

function bytesOf(buffer: Buffer): Uint8Array {
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function headersFromNode(raw: Record<string, string | string[] | undefined>): EndpointHeaders {
  const headers: EndpointHeaders = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    headers[key] = Array.isArray(value) ? value.map((item) => String(item)) : String(value);
  }
  return headers;
}

function headerCount(headers: EndpointHeaders): number {
  return Object.keys(headers).length;
}

function headerBytes(headers: EndpointHeaders): number {
  let total = 0;
  for (const [key, value] of Object.entries(headers)) {
    total += Buffer.byteLength(key) + 2;
    if (Array.isArray(value)) {
      for (const item of value) total += Buffer.byteLength(String(item)) + 2;
    } else total += Buffer.byteLength(String(value)) + 2;
  }
  return total;
}

function notify(session: NodeSession): void {
  for (const waiter of [...session.waiters]) waiter();
  session.waiters.clear();
}

function notifyConn(conn: ConnState): void {
  for (const waiter of [...conn.waiters]) waiter();
  conn.waiters.clear();
}

function closeWaiter<T>(waiter: Waiter<T>, message: string): void {
  waiter.reject(new EndpointError('closed', message));
}

function waitForSocketConnect(
  socket: net.Socket,
  event: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      socket.off('error', onError);
      socket.off(event, onReady);
      if (error) {
        socket.destroy();
        reject(error);
      } else resolve();
    };
    const onReady = () => finish();
    const onError = (error: Error) => finish(error);
    const onAbort = () => finish(new EndpointError('closed', 'The connection was closed'));
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (timeoutMs > 0)
      timer = setTimeout(() => finish(new EndpointError('timeout', 'The connection timed out')), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    socket.once(event, onReady);
    socket.once('error', onError);
    if (signal.aborted) onAbort();
  });
}

function setupConnection(
  session: NodeSession,
  socket: net.Socket | tls.TLSSocket,
  id: string,
  options: { incoming: boolean; serverId: string | null },
): ConnState {
  const conn: ConnState = {
    id,
    session,
    socket,
    chunks: [],
    buffered: 0,
    ended: false,
    closed: false,
    error: null,
    waiters: new Set(),
    bytesRead: 0,
    bytesWritten: 0,
    forceClosed: false,
    refill: () => {},
  };
  session.connections.set(id, conn);
  socket.pause();
  const fill = () => {
    if (conn.closed) return;
    let chunk: Buffer | null;
    while (conn.buffered < SOCKET_BUFFER_LIMIT) {
      try {
        chunk = socket.read() as Buffer | null;
      } catch (error: any) {
        conn.error = error;
        conn.ended = true;
        notifyConn(conn);
        return;
      }
      if (chunk === null) break;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as any);
      conn.chunks.push(buffer);
      conn.buffered += buffer.length;
    }
    notifyConn(conn);
  };
  conn.refill = fill;
  const onReadable = () => fill();
  const onEnd = () => {
    conn.ended = true;
    notifyConn(conn);
  };
  const onError = (error: Error) => {
    if (!conn.error) conn.error = error;
    conn.ended = true;
    notifyConn(conn);
  };
  const onClose = () => {
    conn.closed = true;
    conn.ended = true;
    notifyConn(conn);
    notify(session);
  };
  socket.on('readable', onReadable);
  socket.on('end', onEnd);
  socket.on('error', onError);
  socket.on('close', onClose);
  void options;
  return conn;
}

export class NodeEndpointHost implements EndpointHostAdapter {
  private sequence = adapterSequence++;
  private mounts = new Map<string, string>();
  private tlsConfig: Record<string, NodeTlsCredential>;
  private allowPrivateAddresses: boolean;
  private lookup?: NodeEndpointHostOptions['lookup'];
  private custom: NonNullable<NodeEndpointHostOptions['custom']>;
  private sessions = new Map<string, NodeSession>();

  constructor(options: NodeEndpointHostOptions = {}) {
    if (options.mounts) {
      for (const [name, entry] of Object.entries(options.mounts)) {
        const root = typeof entry === 'string' ? entry : entry?.path;
        if (typeof root !== 'string' || root.trim() === '')
          throw new Error(`endpoint mount ${JSON.stringify(name)} needs a path`);
        this.mounts.set(name, path.resolve(root));
      }
    }
    this.tlsConfig = options.tls ?? {};
    this.allowPrivateAddresses = Boolean(options.allowPrivateAddresses);
    this.lookup = options.lookup;
    this.custom = options.custom ?? {};
  }

  private sessionFor(ctx: EndpointAdapterSessionContext): NodeSession {
    let session = this.sessions.get(ctx.sessionId);
    if (!session) {
      session = {
        id: ctx.sessionId,
        limits: ctx.limits,
        callbacks: ctx.callbacks,
        nextId: 1,
        servers: new Map(),
        requests: new Map(),
        connections: new Map(),
        sockets: new Set(),
        waiters: new Set(),
        draining: false,
        closed: false,
      };
      this.sessions.set(ctx.sessionId, session);
    }
    return session;
  }

  private getSession(ctx: { sessionId: string }): NodeSession | null {
    return this.sessions.get(ctx.sessionId) ?? null;
  }

  private nextId(session: NodeSession, prefix: string): string {
    return `${prefix}${this.sequence}_${session.nextId++}`;
  }

  private trackSocket(session: NodeSession, server: ServerState | null, socket: net.Socket): void {
    session.sockets.add(socket);
    server?.sockets.add(socket);
    socket.once('close', () => {
      session.sockets.delete(socket);
      server?.sockets.delete(socket);
    });
  }

  private tlsCredential(name: string, server: boolean) {
    const credential = this.tlsConfig[name];
    if (!credential) throw new EndpointError('invalid', `TLS credential ${JSON.stringify(name)} is not configured`);
    if (server && (!credential.key || !credential.cert))
      throw new EndpointError('invalid', `TLS credential ${JSON.stringify(name)} needs a key and certificate`);
    return credential;
  }

  // ------------------------------------------------------------ HTTP server

  async httpListen(args: { host: string; port: number; tls?: string }, ctx: EndpointAdapterCallContext) {
    const session = this.sessionFor(ctx);
    const credential = args.tls ? this.tlsCredential(args.tls, true) : null;
    const serverOptions: http.ServerOptions = {
      maxHeaderSize: ctx.limits.maxHeaderBytes,
    };
    const server = credential
      ? https.createServer({ ...serverOptions, key: credential.key, cert: credential.cert }, () => {})
      : http.createServer(serverOptions);
    server.maxConnections = ctx.limits.maxConnections;
    const id = this.nextId(session, 'h');
    const state: ServerState = {
      id,
      kind: 'http',
      server,
      session,
      sockets: new Set(),
      closed: false,
      queue: [],
      acceptWaiters: new Set(),
      netQueue: [],
      netWaiters: new Set(),
    };
    session.servers.set(id, state);
    this.attachServerEvents(state);
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onListening = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          server.off('error', onError);
          server.off('listening', onListening);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ host: args.host, port: args.port });
      });
    } catch (error) {
      session.servers.delete(id);
      throw error;
    }
    const address = server.address();
    const host = address && typeof address === 'object' ? address.address : args.host;
    const port = address && typeof address === 'object' ? address.port : args.port;
    return { id, address: host, port, tls: Boolean(credential) };
  }

  private attachServerEvents(state: ServerState): void {
    const server = state.server;
    server.on('connection', (socket: net.Socket) => {
      this.trackSocket(state.session, state, socket);
    });
    if (state.kind === 'http') {
      server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
        this.handleHttpRequest(state, req, res);
      });
    }
  }

  private handleHttpRequest(state: ServerState, req: http.IncomingMessage, res: http.ServerResponse): void {
    const session = state.session;
    const limits = session.limits;
    if (state.closed || session.closed) {
      res.writeHead(503, { Connection: 'close' });
      res.end();
      return;
    }
    const url = String(req.url ?? '/');
    const rawHeaderPairs = Math.floor((req.rawHeaders?.length ?? 0) / 2);
    const headers = headersFromNode(req.headers);
    if (
      rawHeaderPairs > limits.maxHttpHeaders ||
      headerCount(headers) > limits.maxHttpHeaders ||
      headerBytes(headers) > limits.maxHeaderBytes
    ) {
      session.callbacks.reportError('http.request', 'limit', 'The request headers exceed the session limit');
      res.writeHead(431, { Connection: 'close' });
      res.end();
      return;
    }
    const info: HttpRequestInfo = {
      method: String(req.method ?? 'GET'),
      url,
      path: url.split('?')[0] || '/',
      headers,
      remoteAddress: String(req.socket?.remoteAddress ?? ''),
    };
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limits.maxRequestBodyBytes) {
        tooLarge = true;
        session.callbacks.reportError('http.request', 'limit', 'The request body exceeds the session limit');
        res.writeHead(413, { Connection: 'close' });
        res.end();
        res.once('finish', () => req.socket?.destroy());
        return;
      }
      chunks.push(buffer);
    });
    req.on('error', () => {
      // Node reports a client disconnect here; the request is simply dropped.
    });
    req.on('end', () => {
      if (tooLarge || state.closed || session.closed) {
        if (!tooLarge && !res.writableEnded) {
          res.writeHead(503, { Connection: 'close' });
          res.end();
        }
        return;
      }
      const requestState: RequestState = {
        id: this.nextId(session, 'q'),
        session,
        serverId: state.id,
        req,
        res,
        info,
        body: Buffer.concat(chunks),
        accepted: false,
        responded: false,
        dropped: false,
      };
      const onGone = () => {
        if (requestState.responded || requestState.dropped) return;
        requestState.dropped = true;
        if (requestState.accepted) {
          session.requests.delete(requestState.id);
          session.callbacks.onResourceClosed(requestState.id);
        } else {
          const index = state.queue.indexOf(requestState);
          if (index >= 0) state.queue.splice(index, 1);
        }
        notify(session);
      };
      res.once('close', () => {
        if (!requestState.responded) onGone();
      });
      req.once('aborted', onGone);
      if (state.acceptWaiters.size > 0) {
        const waiter = [...state.acceptWaiters][0] as Waiter<RequestState>;
        state.acceptWaiters.delete(waiter);
        waiter.resolve(requestState);
        return;
      }
      if (state.queue.length >= limits.maxQueuedRequests) {
        requestState.responded = true;
        session.callbacks.reportError('http.request', 'limit', 'The request queue is full');
        res.writeHead(503, { Connection: 'close' });
        res.end();
        return;
      }
      state.queue.push(requestState);
    });
  }

  async httpAccept(args: { server: string; timeoutMs: number }, ctx: EndpointAdapterCallContext) {
    const session = this.getSession(ctx);
    const state = session?.servers.get(args.server);
    if (!session || !state || state.closed || state.kind !== 'http')
      throw new EndpointError('closed', 'The server is closed');
    if (state.queue.length > 0) {
      const requestState = state.queue.shift() as RequestState;
      this.acceptRequest(session, requestState);
      return {
        id: requestState.id,
        info: requestState.info,
        body: bytesOf(requestState.body),
      };
    }
    return await new Promise<{
      id: string;
      info: HttpRequestInfo;
      body: Uint8Array;
    } | null>((resolve, reject) => {
      let settled = false;
      const waiter: Waiter<RequestState> = {
        resolve: (requestState) => {
          if (settled) return;
          settled = true;
          cleanup();
          this.acceptRequest(session, requestState);
          resolve({
            id: requestState.id,
            info: requestState.info,
            body: bytesOf(requestState.body),
          });
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => waiter.reject(new EndpointError('closed', 'The accept was cancelled'));
      const timer =
        args.timeoutMs > 0
          ? setTimeout(
              () => waiter.reject(new EndpointError('timeout', 'No request before the timeout')),
              args.timeoutMs,
            )
          : null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        state.acceptWaiters.delete(waiter);
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      if (ctx.signal.aborted) {
        waiter.reject(new EndpointError('closed', 'The accept was cancelled'));
        return;
      }
      state.acceptWaiters.add(waiter);
    });
  }

  private acceptRequest(session: NodeSession, requestState: RequestState) {
    requestState.accepted = true;
    session.requests.set(requestState.id, requestState);
  }

  async httpRespond(
    args: {
      request: string;
      status: number;
      headers: EndpointHeaders;
      body: Uint8Array;
      close: boolean;
    },
    ctx: EndpointAdapterCallContext,
  ): Promise<void> {
    const session = this.getSession(ctx);
    const state = session?.requests.get(args.request);
    if (!session || !state || state.dropped) throw new EndpointError('closed', 'The request is no longer open');
    state.responded = true;
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          state.res.off('finish', onFinish);
          state.res.off('error', onError);
          state.res.off('close', onClose);
        };
        const onFinish = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onError = (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        };
        const onClose = () => {
          if (settled || state.res.writableFinished) return;
          settled = true;
          cleanup();
          reject(new EndpointError('closed', 'The connection closed before the response finished'));
        };
        state.res.once('finish', onFinish);
        state.res.once('error', onError);
        state.res.once('close', onClose);
        try {
          for (const [name, value] of Object.entries(args.headers)) {
            state.res.setHeader(name, value);
          }
          if (args.close) state.res.setHeader('Connection', 'close');
          state.res.writeHead(args.status);
          state.res.end(args.body.length ? Buffer.from(args.body) : undefined);
        } catch (error: any) {
          cleanup();
          if (!settled) {
            settled = true;
            reject(new EndpointError('invalid', String(error?.message ?? 'Could not write the response')));
          }
        }
      });
    } catch (error) {
      state.res.destroy();
      throw error;
    } finally {
      session.requests.delete(state.id);
      notify(session);
    }
  }

  async httpCancel(args: { request: string }, ctx: EndpointAdapterCallContext): Promise<void> {
    const session = this.getSession(ctx);
    const state = session?.requests.get(args.request);
    if (!session || !state) return;
    state.responded = true;
    state.dropped = true;
    session.requests.delete(state.id);
    try {
      state.res.destroy();
      state.req.socket?.destroy();
    } catch {
      // Already gone.
    }
    notify(session);
  }

  async httpClose(args: { server: string }, ctx: EndpointAdapterCallContext): Promise<void> {
    const session = this.getSession(ctx);
    const state = session?.servers.get(args.server);
    if (!session || !state) return;
    state.closed = true;
    session.servers.delete(state.id);
    for (const waiter of [...state.acceptWaiters]) closeWaiter(waiter, 'The server closed');
    state.acceptWaiters.clear();
    const queued = state.queue.splice(0);
    for (const requestState of queued) {
      if (requestState.responded) continue;
      requestState.responded = true;
      requestState.res.writeHead(503, { Connection: 'close' });
      requestState.res.end();
    }
    const server = state.server as http.Server | https.Server;
    server.close();
    (server as any).closeIdleConnections?.();
    notify(session);
  }

  // ------------------------------------------------------------ HTTP client

  private async resolveTarget(
    host: string,
    allowPrivate: boolean,
    options: { allowLocalhost: boolean },
  ): Promise<{ address: string; family?: number }> {
    if (isIpLiteral(host)) {
      const kind = classifyAddress(host);
      if (kind && kind !== 'public' && !allowPrivate && !this.allowPrivateAddresses) {
        // A literal address in an explicit grant is already concrete, so it
        // stays allowed even without allowPrivate.
      }
      return { address: host, family: host.includes(':') ? 6 : 4 };
    }
    const localhost = isLoopbackHostname(host);
    if (localhost && !options.allowLocalhost) throw new EndpointError('denied', 'Loopback access is not allowed');
    let resolved: Array<{ address: string; family?: number }>;
    try {
      resolved = this.lookup ? await this.lookup(host) : await dns.lookup(host, { all: true, verbatim: true });
    } catch (error: any) {
      throw new EndpointError(
        'unavailable',
        `Could not resolve ${host}: ${String(error?.code ?? error?.message ?? error)}`,
      );
    }
    if (!Array.isArray(resolved) || resolved.length === 0)
      throw new EndpointError('unavailable', `Could not resolve ${host}`);
    const allowed = resolved.filter((entry) => {
      if (!isNonPublicAddress(entry.address)) return true;
      if (allowPrivate || this.allowPrivateAddresses) return true;
      if (localhost) return true;
      return false;
    });
    if (allowed.length === 0) {
      const sample = resolved[0]?.address ?? 'unknown';
      throw new EndpointError(
        'denied',
        `${host} resolved to ${sample}, which is private; add allowPrivate or a development grant`,
      );
    }
    return allowed[0] as { address: string; family?: number };
  }

  async httpFetch(
    args: {
      method: string;
      url: string;
      headers: EndpointHeaders;
      body: Uint8Array | null;
      timeoutMs: number;
    },
    ctx: EndpointAdapterCallContext,
  ): Promise<HttpFetchResult> {
    let currentUrl = normalizeOriginUrl(args.url);
    let method = args.method;
    let body = args.body;
    let headers = { ...args.headers };
    let allowPrivate = ctx.checkFetch(currentUrl.href, method).allowPrivate;
    const maxRedirects = 5;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const response = await this.requestOnce(currentUrl, method, headers, body, args.timeoutMs, ctx, allowPrivate);
      const status = response.status;
      const location = response.headers.location;
      const redirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
      if (redirect && typeof location === 'string' && location.length > 0) {
        if (hop === maxRedirects) throw new EndpointError('unavailable', 'Too many redirects');
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new EndpointError('invalid', 'The redirect location is invalid');
        }
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:')
          throw new EndpointError('denied', 'The redirect scheme is not allowed');
        if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:')
          throw new EndpointError('denied', 'HTTPS redirects to HTTP are not allowed');
        if (nextUrl.username || nextUrl.password)
          throw new EndpointError('invalid', 'Redirect URLs with credentials are not supported');
        let nextMethod = method;
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          nextMethod = 'GET';
          body = null;
        }
        const grant = ctx.checkFetch(nextUrl.href, nextMethod);
        allowPrivate = grant.allowPrivate;
        headers = { ...headers };
        delete headers.host;
        delete headers.Host;
        delete headers['content-length'];
        delete headers['Content-Length'];
        currentUrl = nextUrl;
        method = nextMethod;
        continue;
      }
      return {
        status,
        headers: response.headers,
        url: currentUrl.href,
        body: response.body,
      };
    }
    throw new EndpointError('unavailable', 'Too many redirects');
  }

  private async requestOnce(
    url: URL,
    method: string,
    headers: EndpointHeaders,
    body: Uint8Array | null,
    timeoutMs: number,
    ctx: EndpointAdapterCallContext,
    allowPrivate: boolean,
  ): Promise<{ status: number; headers: EndpointHeaders; body: Uint8Array }> {
    const scheme = urlScheme(url);
    const target = await this.resolveTarget(url.hostname.replace(/^\[|\]$/g, ''), allowPrivate, {
      allowLocalhost: true,
    });
    if (ctx.signal.aborted) throw new EndpointError('closed', 'The request was closed');
    const outgoing: EndpointHeaders = { ...headers };
    if (!Object.keys(outgoing).some((key) => key.toLowerCase() === 'host')) outgoing.Host = url.host;
    if (body && body.length > 0) outgoing['Content-Length'] = String(body.length);
    const options = {
      host: target.address,
      port: urlPort(url),
      path: `${url.pathname || '/'}${url.search}`,
      method,
      headers: outgoing as http.OutgoingHttpHeaders,
      servername: isIpLiteral(url.hostname) ? undefined : url.hostname,
      rejectUnauthorized: true,
      agent: false,
      maxHeaderSize: ctx.limits.maxHeaderBytes,
    };
    const transport = scheme === 'https' ? https : http;
    return await new Promise((resolve, reject) => {
      let settled = false;
      let req: http.ClientRequest;
      const finish = (error: Error | null, value?: any) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve(value);
      };
      const onAbort = () => {
        finish(new EndpointError('closed', 'The request was closed'));
        req.destroy();
      };
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              finish(new EndpointError('timeout', 'The HTTP request timed out'));
              req.destroy();
            }, timeoutMs)
          : null;
      try {
        req = transport.request(options, (res) => {
          const status = Number(res.statusCode ?? 0);
          const responseHeaders = headersFromNode(res.headers);
          const rawCount = Math.floor((res.rawHeaders?.length ?? 0) / 2);
          if (
            rawCount > ctx.limits.maxHttpHeaders ||
            headerCount(responseHeaders) > ctx.limits.maxHttpHeaders ||
            headerBytes(responseHeaders) > ctx.limits.maxHeaderBytes
          ) {
            finish(new EndpointError('limit', 'The response headers exceed the session limit'));
            res.destroy();
            req.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buffer.length;
            if (total > ctx.limits.maxResponseBodyBytes) {
              finish(new EndpointError('limit', 'The response body exceeds the session limit'));
              res.destroy();
              req.destroy();
              return;
            }
            chunks.push(buffer);
          });
          res.on('end', () => {
            finish(null, {
              status,
              headers: responseHeaders,
              body: bytesOf(Buffer.concat(chunks)),
            });
          });
          res.on('error', (error) => finish(error));
          res.on('aborted', () => finish(new EndpointError('closed', 'The response was aborted')));
        });
      } catch (error: any) {
        finish(error);
        return;
      }
      req.on('error', (error) => finish(error));
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      try {
        if (body && body.length > 0) req.end(Buffer.from(body));
        else req.end();
      } catch (error: any) {
        finish(error);
      }
    });
  }

  // ---------------------------------------------------------------- raw net

  async netListen(args: { host: string; port: number; tls?: string }, ctx: EndpointAdapterCallContext) {
    const session = this.sessionFor(ctx);
    const credential = args.tls ? this.tlsCredential(args.tls, true) : null;
    const server = credential ? tls.createServer({ key: credential.key, cert: credential.cert }) : net.createServer();
    server.maxConnections = ctx.limits.maxConnections;
    const id = this.nextId(session, 'n');
    const state: ServerState = {
      id,
      kind: 'net',
      server,
      session,
      sockets: new Set(),
      closed: false,
      queue: [],
      acceptWaiters: new Set(),
      netQueue: [],
      netWaiters: new Set(),
    };
    session.servers.set(id, state);
    server.on('connection', (socket: net.Socket) => {
      this.trackSocket(session, state, socket);
    });
    if (credential) {
      server.on('secureConnection', (socket: tls.TLSSocket) => {
        this.trackSocket(session, state, socket);
        this.handleNetConnection(state, socket);
      });
      server.on('tlsClientError', (_error: Error, socket: tls.TLSSocket) => {
        try {
          socket.destroy();
        } catch {
          // Already gone.
        }
      });
    } else {
      (server as net.Server).on('connection', (socket: net.Socket) => {
        this.handleNetConnection(state, socket);
      });
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onListening = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          server.off('error', onError);
          server.off('listening', onListening);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ host: args.host, port: args.port });
      });
    } catch (error) {
      session.servers.delete(id);
      throw error;
    }
    const address = server.address();
    const host = address && typeof address === 'object' ? address.address : args.host;
    const port = address && typeof address === 'object' ? address.port : args.port;
    return { id, address: host, port, tls: Boolean(credential) };
  }

  private handleNetConnection(state: ServerState, socket: net.Socket | tls.TLSSocket): void {
    const session = state.session;
    if (state.closed || session.closed) {
      socket.destroy();
      return;
    }
    if (session.connections.size >= session.limits.maxSessionResources) {
      socket.destroy();
      return;
    }
    const id = this.nextId(session, 'c');
    const conn = setupConnection(session, socket, id, {
      incoming: true,
      serverId: state.id,
    });
    if (state.netWaiters.size > 0) {
      const waiter = [...state.netWaiters][0] as Waiter<ConnState>;
      state.netWaiters.delete(waiter);
      waiter.resolve(conn);
      return;
    }
    if (state.netQueue.length >= session.limits.maxQueuedRequests) {
      session.callbacks.reportError('net.accept', 'limit', 'The connection queue is full');
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
      session.connections.delete(conn.id);
      return;
    }
    state.netQueue.push(conn);
  }

  async netAccept(args: { server: string; timeoutMs: number }, ctx: EndpointAdapterCallContext) {
    const session = this.getSession(ctx);
    const state = session?.servers.get(args.server);
    if (!session || !state || state.closed || state.kind !== 'net')
      throw new EndpointError('closed', 'The server is closed');
    if (state.netQueue.length > 0) {
      const conn = state.netQueue.shift() as ConnState;
      return { id: conn.id };
    }
    return await new Promise<{ id: string } | null>((resolve, reject) => {
      let settled = false;
      const waiter: Waiter<ConnState> = {
        resolve: (conn) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ id: conn.id });
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => waiter.reject(new EndpointError('closed', 'The accept was cancelled'));
      const timer =
        args.timeoutMs > 0
          ? setTimeout(
              () => waiter.reject(new EndpointError('timeout', 'No connection before the timeout')),
              args.timeoutMs,
            )
          : null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        state.netWaiters.delete(waiter);
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      if (ctx.signal.aborted) {
        waiter.reject(new EndpointError('closed', 'The accept was cancelled'));
        return;
      }
      state.netWaiters.add(waiter);
    });
  }

  async netConnect(
    args: {
      host: string;
      port: number;
      tls: true | string | null;
      allowPrivate: boolean;
    },
    ctx: EndpointAdapterCallContext,
  ): Promise<{ id: string }> {
    const session = this.sessionFor(ctx);
    const target = await this.resolveTarget(args.host, args.allowPrivate, {
      allowLocalhost: true,
    });
    let socket: net.Socket | tls.TLSSocket;
    if (args.tls) {
      const credential = typeof args.tls === 'string' ? this.tlsCredential(args.tls, false) : {};
      const options: tls.ConnectionOptions = {
        host: target.address,
        port: args.port,
        servername: isIpLiteral(args.host) ? undefined : args.host,
        rejectUnauthorized: credential.rejectUnauthorized ?? true,
      };
      if (credential.ca) options.ca = credential.ca;
      if (credential.cert) options.cert = credential.cert;
      if (credential.key) options.key = credential.key;
      socket = tls.connect(options);
      await waitForSocketConnect(socket, 'secureConnect', ctx.limits.httpTimeoutMs, ctx.signal);
    } else {
      socket = net.connect({ host: target.address, port: args.port });
      await waitForSocketConnect(socket, 'connect', ctx.limits.httpTimeoutMs, ctx.signal);
    }
    this.trackSocket(session, null, socket);
    const id = this.nextId(session, 'c');
    setupConnection(session, socket, id, {
      incoming: false,
      serverId: null,
    });
    return { id };
  }

  async netRead(
    args: { connection: string; maxBytes: number; timeoutMs: number },
    ctx: EndpointAdapterCallContext,
  ): Promise<Uint8Array | null> {
    const session = this.getSession(ctx);
    const conn = session?.connections.get(args.connection);
    if (!session || !conn) throw new EndpointError('closed', 'The connection is closed');
    const waitForData = async (): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          ctx.signal.removeEventListener('abort', onAbort);
          conn.waiters.delete(onWake);
          if (error) reject(error);
          else resolve();
        };
        const onWake = () => finish();
        const onAbort = () => finish(new EndpointError('closed', 'The read was cancelled'));
        const timer =
          args.timeoutMs > 0
            ? setTimeout(() => finish(new EndpointError('timeout', 'The socket read timed out')), args.timeoutMs)
            : null;
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        conn.waiters.add(onWake);
        if (ctx.signal.aborted) onAbort();
      });
    };
    while (conn.buffered === 0 && !conn.ended && !conn.closed && !conn.error && !ctx.signal.aborted) {
      await waitForData();
      if (conn.buffered === 0 && !conn.ended && !conn.closed && !conn.error) conn.refill();
    }
    if (ctx.signal.aborted) throw new EndpointError('closed', 'The read was cancelled');
    if (conn.forceClosed) throw new EndpointError('closed', 'The connection is closed');
    if (conn.buffered === 0) {
      if (conn.error && !conn.ended && !conn.closed)
        throw new EndpointError('unavailable', String(conn.error.message ?? 'The connection failed'));
      if (conn.ended || conn.closed) return null;
    }
    const take = Math.min(args.maxBytes, conn.buffered);
    const parts: Buffer[] = [];
    let remaining = take;
    while (remaining > 0 && conn.chunks.length > 0) {
      const head = conn.chunks[0] as Buffer;
      if (head.length <= remaining) {
        conn.chunks.shift();
        parts.push(head);
        conn.buffered -= head.length;
        remaining -= head.length;
      } else {
        parts.push(head.subarray(0, remaining));
        conn.chunks[0] = head.subarray(remaining);
        conn.buffered -= remaining;
        remaining = 0;
      }
    }
    const data = Buffer.concat(parts);
    conn.bytesRead += data.length;
    if (conn.bytesRead + conn.bytesWritten > ctx.limits.maxSocketBytes) {
      try {
        conn.socket.destroy();
      } catch {
        // Already gone.
      }
      throw new EndpointError('limit', 'The connection byte budget was exceeded');
    }
    if (!conn.ended && !conn.closed) conn.refill();
    return bytesOf(data);
  }

  async netWrite(args: { connection: string; data: Uint8Array }, ctx: EndpointAdapterCallContext): Promise<void> {
    const session = this.getSession(ctx);
    const conn = session?.connections.get(args.connection);
    if (!session || !conn || conn.closed || conn.error) throw new EndpointError('closed', 'The connection is closed');
    if (conn.bytesRead + conn.bytesWritten + args.data.length > ctx.limits.maxSocketBytes)
      throw new EndpointError('limit', 'The connection byte budget was exceeded');
    if (ctx.signal.aborted) throw new EndpointError('closed', 'The write was cancelled');
    const buffer = Buffer.from(args.data);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let callbackDone = false;
      let drainDone = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        ctx.signal.removeEventListener('abort', onAbort);
        conn.socket.off('drain', onDrain);
        conn.socket.off('close', onClose);
        conn.socket.off('error', onError);
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        if (callbackDone && drainDone) finish();
      };
      const onDrain = () => {
        drainDone = true;
        check();
      };
      const onClose = () => finish(new EndpointError('closed', 'The connection closed'));
      const onError = (error: Error) => finish(error);
      const onAbort = () => finish(new EndpointError('closed', 'The write was cancelled'));
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      conn.socket.once('close', onClose);
      conn.socket.once('error', onError);
      let accepted: boolean;
      try {
        accepted = conn.socket.write(buffer, (error?: Error | null) => {
          if (error) {
            finish(error);
            return;
          }
          callbackDone = true;
          check();
        });
      } catch (error: any) {
        finish(error);
        return;
      }
      if (accepted) drainDone = true;
      else {
        drainDone = false;
        conn.socket.once('drain', onDrain);
      }
      if (ctx.signal.aborted) onAbort();
      check();
    });
    conn.bytesWritten += args.data.length;
  }

  async netClose(args: { connection: string }, ctx: EndpointAdapterCallContext): Promise<void> {
    const session = this.getSession(ctx);
    const conn = session?.connections.get(args.connection);
    if (!session || !conn) return;
    conn.closed = true;
    conn.ended = true;
    conn.forceClosed = true;
    session.connections.delete(conn.id);
    try {
      conn.socket.destroy();
    } catch {
      // Already gone.
    }
    notifyConn(conn);
    notify(session);
  }

  async netCloseServer(args: { server: string }, ctx: EndpointAdapterCallContext): Promise<void> {
    const session = this.getSession(ctx);
    const state = session?.servers.get(args.server);
    if (!session || !state) return;
    state.closed = true;
    session.servers.delete(state.id);
    for (const waiter of [...state.netWaiters]) closeWaiter(waiter, 'The server closed');
    state.netWaiters.clear();
    for (const conn of state.netQueue.splice(0)) {
      conn.closed = true;
      conn.ended = true;
      conn.forceClosed = true;
      session.connections.delete(conn.id);
      try {
        conn.socket.destroy();
      } catch {
        // Already gone.
      }
      notifyConn(conn);
    }
    try {
      state.server.close();
    } catch {
      // Already closed.
    }
    notify(session);
  }

  // ----------------------------------------------------------------- mounts

  private mountRoot(mount: string): string {
    const root = this.mounts.get(mount);
    if (!root) throw new EndpointError('denied', `Mount ${JSON.stringify(mount)} is not available`);
    return root;
  }

  private relativePath(pathText: string): string {
    if (String(pathText).includes('\0')) throw new EndpointError('invalid', 'The path contains a null byte');
    const segments: string[] = [];
    for (const segment of String(pathText).split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') throw new EndpointError('invalid', 'The path escapes the mount');
      segments.push(segment);
    }
    return segments.join('/');
  }

  private inside(root: string, candidate: string): boolean {
    return candidate === root || candidate.startsWith(root + path.sep);
  }

  private async rootReal(mount: string): Promise<string> {
    const root = this.mountRoot(mount);
    try {
      return await fs.realpath(root);
    } catch {
      throw new EndpointError('unavailable', 'The mount directory is missing');
    }
  }

  private async resolveExisting(mount: string, relative: string): Promise<string> {
    const root = await this.rootReal(mount);
    const resolved = path.resolve(root, relative);
    if (!this.inside(root, resolved)) throw new EndpointError('invalid', 'The path escapes the mount');
    let real: string;
    try {
      real = await fs.realpath(resolved);
    } catch (error: any) {
      if (error?.code === 'ENOENT') throw new EndpointError('invalid', 'File not found');
      throw error;
    }
    if (!this.inside(root, real))
      throw new EndpointError('denied', 'The path escapes the mount through a symbolic link');
    return resolved;
  }

  private async resolveParent(
    mount: string,
    relative: string,
  ): Promise<{ root: string; target: string; parentReal: string }> {
    const root = await this.rootReal(mount);
    const target = path.resolve(root, relative);
    if (!this.inside(root, target)) throw new EndpointError('invalid', 'The path escapes the mount');
    // If the target exists, make sure a symlink does not point out of the mount.
    try {
      const real = await fs.realpath(target);
      if (!this.inside(root, real))
        throw new EndpointError('denied', 'The path escapes the mount through a symbolic link');
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
    // Find the nearest existing ancestor to check its real path.
    let parent = path.dirname(target);
    for (;;) {
      try {
        const realParent = await fs.realpath(parent);
        if (!this.inside(root, realParent))
          throw new EndpointError('denied', 'The path escapes the mount through a symbolic link');
        return { root, target, parentReal: realParent };
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
    }
    throw new EndpointError('invalid', 'The mount directory is missing');
  }

  async fsRead(args: { mount: string; path: string }, ctx: EndpointAdapterCallContext): Promise<Uint8Array> {
    const relative = this.relativePath(args.path);
    if (!relative) throw new EndpointError('invalid', 'The path is a directory');
    const real = await this.resolveExisting(args.mount, relative);
    const stat = await fs.stat(real);
    if (stat.isDirectory()) throw new EndpointError('invalid', 'The path is a directory');
    if (stat.size > ctx.limits.maxFileBytes) throw new EndpointError('limit', 'The file exceeds the size limit');
    const data = await fs.readFile(real);
    return new Uint8Array(data);
  }

  async fsWrite(
    args: { mount: string; path: string; data: Uint8Array },
    ctx: EndpointAdapterCallContext,
  ): Promise<void> {
    const relative = this.relativePath(args.path);
    if (!relative) throw new EndpointError('invalid', 'Cannot write to the mount root');
    if (args.data.length > ctx.limits.maxFileBytes) throw new EndpointError('limit', 'The file exceeds the size limit');
    const { target } = await this.resolveParent(args.mount, relative);
    try {
      const stat = await fs.stat(target);
      if (stat.isDirectory()) throw new EndpointError('invalid', 'The path is a directory');
    } catch (error: any) {
      if (error instanceof EndpointError) throw error;
      if (error?.code !== 'ENOENT') throw error;
    }
    await fs.writeFile(target, Buffer.from(args.data));
  }

  async fsList(
    args: { mount: string; path: string; maxEntries: number },
    ctx: EndpointAdapterCallContext,
  ): Promise<EndpointFileEntry[]> {
    const relative = this.relativePath(args.path);
    const real = await this.resolveExisting(args.mount, relative);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new EndpointError('invalid', 'The path is not a directory');
    const dirents = await fs.readdir(real, { withFileTypes: true });
    if (dirents.length > ctx.limits.maxListEntries)
      throw new EndpointError('limit', 'The directory listing exceeds the session limit');
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    const entries: EndpointFileEntry[] = [];
    for (const dirent of dirents) {
      const childPath = path.join(real, dirent.name);
      const childStat = await fs.lstat(childPath);
      const prefix = relative ? `${relative}/` : '';
      entries.push({
        path: `${prefix}${dirent.name}`,
        name: dirent.name,
        type: dirent.isDirectory() ? 'directory' : 'file',
        size: childStat.size,
      });
    }
    return entries;
  }

  async fsStat(args: { mount: string; path: string }, _ctx: EndpointAdapterCallContext): Promise<EndpointFileStat> {
    const relative = this.relativePath(args.path);
    const real = await this.resolveExisting(args.mount, relative);
    const stat = await fs.stat(real);
    return {
      type: stat.isDirectory() ? 'directory' : 'file',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  async fsMkdir(
    args: { mount: string; path: string; recursive: boolean },
    _ctx: EndpointAdapterCallContext,
  ): Promise<void> {
    const relative = this.relativePath(args.path);
    if (!relative) throw new EndpointError('invalid', 'The mount root already exists');
    const { target } = await this.resolveParent(args.mount, relative);
    try {
      await fs.mkdir(target, { recursive: Boolean(args.recursive) });
    } catch (error: any) {
      if (error?.code === 'ENOENT' && !args.recursive)
        throw new EndpointError('invalid', 'The parent directory is missing');
      throw error;
    }
  }

  async fsRemove(
    args: { mount: string; path: string; recursive: boolean },
    _ctx: EndpointAdapterCallContext,
  ): Promise<void> {
    const relative = this.relativePath(args.path);
    if (!relative) throw new EndpointError('invalid', 'Cannot remove the mount root');
    const real = await this.resolveExisting(args.mount, relative);
    const stat = await fs.lstat(real);
    if (stat.isDirectory() && !args.recursive)
      throw new EndpointError('invalid', 'Removing a directory needs recursive: true');
    if (stat.isDirectory()) {
      await fs.rm(real, { recursive: true, force: false });
    } else {
      await fs.unlink(real);
    }
  }

  async fsRename(args: { mount: string; from: string; to: string }, _ctx: EndpointAdapterCallContext): Promise<void> {
    const fromRelative = this.relativePath(args.from);
    const toRelative = this.relativePath(args.to);
    if (!fromRelative || !toRelative) throw new EndpointError('invalid', 'Cannot rename a mount root');
    const fromReal = await this.resolveExisting(args.mount, fromRelative);
    const { target } = await this.resolveParent(args.mount, toRelative);
    await fs.rename(fromReal, target);
  }

  // ----------------------------------------------------------------- custom

  async hostCall(
    args: { name: string; method: string; args: unknown },
    ctx: EndpointAdapterCallContext,
  ): Promise<unknown> {
    const group = this.custom[args.name];
    const handler = group?.[args.method];
    if (typeof handler !== 'function')
      throw new EndpointError('unsupported', `Custom endpoint ${args.name}.${args.method} is not registered`);
    return await handler(args.args, {
      sessionId: ctx.sessionId,
      signal: ctx.signal,
    });
  }

  // --------------------------------------------------------- session close

  async drainSession(ctx: EndpointAdapterSessionContext, timeoutMs: number): Promise<void> {
    const session = this.sessions.get(ctx.sessionId);
    if (!session) return;
    session.draining = true;
    const hasActive = () => session.requests.size > 0 || [...session.connections.values()].some((conn) => !conn.closed);
    if (!hasActive()) {
      this.destroySockets(session);
      return;
    }
    if (timeoutMs <= 0) {
      this.destroySockets(session);
      return;
    }
    const done = await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        session.waiters.delete(check);
        resolve(value);
      };
      const check = () => {
        if (!hasActive()) finish(true);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      session.waiters.add(check);
      check();
    });
    if (!done) this.destroySockets(session);
    else this.destroySockets(session);
  }

  private destroySockets(session: NodeSession): void {
    for (const state of session.servers.values()) {
      state.closed = true;
      for (const waiter of [...state.acceptWaiters]) closeWaiter(waiter, 'The service stopped');
      state.acceptWaiters.clear();
      for (const waiter of [...state.netWaiters]) closeWaiter(waiter, 'The service stopped');
      state.netWaiters.clear();
      const queued = state.queue.splice(0);
      for (const requestState of queued) {
        if (requestState.responded) continue;
        requestState.responded = true;
        try {
          requestState.res.writeHead(503, { Connection: 'close' });
          requestState.res.end();
        } catch {
          // Socket may already be gone.
        }
      }
      for (const conn of state.netQueue.splice(0)) {
        conn.closed = true;
        conn.ended = true;
        conn.forceClosed = true;
        session.connections.delete(conn.id);
        try {
          conn.socket.destroy();
        } catch {
          // Already gone.
        }
        notifyConn(conn);
      }
      try {
        const server = state.server as http.Server | https.Server;
        server.close();
        (server as any).closeAllConnections?.();
      } catch {
        // Already closed.
      }
    }
    session.servers.clear();
    for (const socket of [...session.sockets]) {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
    session.sockets.clear();
    for (const conn of session.connections.values()) {
      conn.closed = true;
      conn.ended = true;
      conn.forceClosed = true;
      notifyConn(conn);
    }
    for (const requestState of session.requests.values()) {
      if (requestState.responded) continue;
      requestState.responded = true;
      try {
        requestState.res.destroy();
      } catch {
        // Already gone.
      }
    }
    notify(session);
  }

  async closeSession(ctx: EndpointAdapterSessionContext): Promise<void> {
    const session = this.sessions.get(ctx.sessionId);
    if (!session) return;
    session.closed = true;
    this.destroySockets(session);
    for (const conn of session.connections.values()) {
      conn.closed = true;
      conn.ended = true;
      conn.forceClosed = true;
      notifyConn(conn);
    }
    session.connections.clear();
    session.requests.clear();
    session.servers.clear();
    notify(session);
    this.sessions.delete(ctx.sessionId);
  }
}

/** Create a Node host adapter for HTTP, network, filesystem and custom calls. */
export function createNodeEndpointHost(options: NodeEndpointHostOptions = {}): EndpointHostAdapter {
  return new NodeEndpointHost(options);
}
