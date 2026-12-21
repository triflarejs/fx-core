/**
 * Host-side endpoint broker.
 *
 * One broker serves one run session. It owns the grant checks, handle table,
 * limits, events, project mount, stop/drain and cleanup. Adapter calls run in
 * the trusted host; the VM never sees sockets or host files.
 */
import type { ProjectFs } from '../../fs.js';
import { parseHostPort } from './address.js';
import { EndpointHandleTable, type HandleFamily, type HandleRecord } from './handles.js';
import { checkPolicyCall, matchHttpFetchGrant, matchNetConnectGrant } from './grants.js';
import {
  decodeText,
  encodeBytes,
  errorOf,
  fail,
  headerBytes,
  headerCount,
  ok,
  parseEncoding,
  parseHeaders,
  parseJson,
  parseJsonObject,
  toNumber,
  toStringArg,
} from './result.js';
import {
  EndpointError,
  type EndpointAdapterCallContext,
  type EndpointAdapterCallbacks,
  type EndpointAdapterSessionContext,
  type EndpointFileEntry,
  type EndpointHeaders,
  type EndpointHostAdapter,
  type EndpointPolicy,
  type EndpointResult,
  type EndpointResultCode,
  type EndpointState,
  type HttpRequestInfo,
} from './types.js';
import type { EndpointCallMessage, EndpointWireMessage } from './wire.js';

export interface EndpointBrokerOptions {
  sessionId: string;
  policy: EndpointPolicy;
  adapter?: EndpointHostAdapter | null;
  projectFs?: ProjectFs | null;
  onEvent?: (event: any) => void;
  send: (message: EndpointWireMessage) => void;
  drainTimeout?: number;
}

export interface EndpointSummary {
  opened: number;
  closed: number;
  open: number;
  bytesIn: number;
  bytesOut: number;
  errors: Array<{
    operation: string;
    code: EndpointResultCode;
    message: string;
  }>;
}

const NEW_WORK_OPS = new Set(['http.listen', 'net.listen', 'net.connect', 'http.fetch', 'http.accept', 'net.accept']);

const encoder = new TextEncoder();

function parseTlsName(options: Record<string, any>): string | undefined {
  if (options.tls === undefined || options.tls === null || options.tls === false) return undefined;
  if (typeof options.tls !== 'string' || options.tls.trim() === '')
    throw new EndpointError('invalid', 'The "tls" option must be a credential name');
  return options.tls;
}

function normalizeHeaders(value: unknown): EndpointHeaders {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as EndpointHeaders;
}

function normalizeInfo(value: any): HttpRequestInfo {
  return {
    method: String(value?.method ?? 'GET'),
    url: String(value?.url ?? '/'),
    path: String(value?.path ?? '/'),
    headers: normalizeHeaders(value?.headers),
    remoteAddress: String(value?.remoteAddress ?? ''),
  };
}

export class EndpointBroker {
  private sessionId: string;
  private policy: EndpointPolicy;
  private adapter: EndpointHostAdapter | null;
  private projectFs: ProjectFs | null;
  private onEvent?: (event: any) => void;
  private send: (message: EndpointWireMessage) => void;
  private drainTimeout: number;
  private handles = new EndpointHandleTable();
  private closedHandles = new Map<string, HandleFamily>();
  private pending = new Map<number, { abort: AbortController; op: string }>();
  private openedCount = 0;
  private closedCount = 0;
  private bytesIn = 0;
  private bytesOut = 0;
  private errors: Array<{
    operation: string;
    code: EndpointResultCode;
    message: string;
  }> = [];
  private drainingFlag = false;
  private stoppedFlag = false;
  private closedFlag = false;
  private adapterOpenTask: Promise<void> | null = null;
  private adapterOpened = false;
  private adapterClosed = false;
  private stopTask: Promise<void> | null = null;
  private closeTask: Promise<EndpointSummary> | null = null;
  private callbacks: EndpointAdapterCallbacks;

  constructor(options: EndpointBrokerOptions) {
    this.sessionId = options.sessionId;
    this.policy = options.policy;
    this.adapter = options.adapter ?? null;
    this.projectFs = options.projectFs ?? null;
    this.onEvent = options.onEvent;
    this.send = options.send;
    this.drainTimeout = Math.max(0, Number(options.drainTimeout ?? 5000));
    this.callbacks = {
      onResourceClosed: (adapterId) => this.handleAdapterClosed(adapterId),
      reportError: (operation, code, message) => this.recordError(operation, code, message),
    };
  }

  get stats(): EndpointSummary {
    return {
      opened: this.openedCount,
      closed: this.closedCount,
      open: this.handles.size,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      errors: this.errors.map((entry) => ({ ...entry })),
    };
  }

  stateSnapshot(): EndpointState {
    let active = 0;
    for (const [, record] of this.handles.entries()) {
      if (record.family === 'http-request' || record.family === 'net-connection') active += 1;
    }
    return {
      open: this.handles.size,
      active,
      draining: this.drainingFlag,
      stopped: this.stoppedFlag,
    };
  }

  handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const message = raw as any;
    if (message.type !== 'endpoint' || message.session !== this.sessionId) return;
    if (message.action === 'local-error') {
      const code = String(message.code ?? 'invalid') as any;
      if (this.shouldRecord(code))
        this.recordError(String(message.operation ?? 'endpoint'), code, String(message.message ?? ''));
      return;
    }
    if (message.action !== 'call') return;
    if (!Number.isInteger(message.id)) return;
    const args = Array.isArray(message.args) ? message.args : [];
    void this.dispatchCall({
      ...message,
      args,
      op: String(message.op ?? ''),
    });
  }

  private async dispatchCall(message: EndpointCallMessage): Promise<void> {
    const { id, op } = message;
    if (op === '$stop') {
      await this.handleStop(id);
      return;
    }
    if (this.closedFlag || this.stoppedFlag) {
      this.sendReply(id, fail('closed', 'The run session has ended'));
      return;
    }
    if (this.drainingFlag && NEW_WORK_OPS.has(op)) {
      this.sendReply(id, fail('closed', 'The service is stopping'));
      return;
    }
    const abort = new AbortController();
    this.pending.set(id, { abort, op });
    let result: EndpointResult<any>;
    try {
      const grantError = checkPolicyCall(this.policy, op, message.args);
      if (grantError) {
        result = fail(grantError.code, grantError.message);
      } else {
        const work = this.execute(op, message.args, abort.signal);
        result = await this.raceAbort(work, abort.signal);
      }
    } catch (error) {
      result = this.resultFromError(error);
    } finally {
      this.pending.delete(id);
    }
    if (!result.ok && this.shouldRecord(result.error.code))
      this.recordError(op, result.error.code, result.error.message);
    this.sendReply(id, result);
  }

  private resultFromError(error: unknown): EndpointResult<never> {
    const mapped = errorOf(error);
    return fail(mapped.code, mapped.message);
  }

  private raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new EndpointError('closed', 'The endpoint operation was closed'));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new EndpointError('closed', 'The endpoint operation was closed'));
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  private shouldRecord(code: EndpointResultCode): boolean {
    return (
      code === 'denied' || code === 'unsupported' || code === 'invalid' || code === 'limit' || code === 'unavailable'
    );
  }

  private recordError(operation: string, code: EndpointResultCode, message: string): void {
    const short = String(message ?? '').slice(0, 240);
    if (this.errors.length < 50) this.errors.push({ operation, code, message: short });
    this.emit(code === 'denied' ? 'endpoint-denied' : 'endpoint-error', {
      operation,
      code,
      message: short,
    });
  }

  private emit(event: string, data: Record<string, unknown>): void {
    if (!this.onEvent) return;
    try {
      this.onEvent({ event, ...data });
    } catch {
      // Observers must not break endpoint work.
    }
  }

  private sendReply(id: number, result: EndpointResult<any>): void {
    try {
      this.send({
        type: 'endpoint',
        action: 'reply',
        session: this.sessionId,
        id,
        result,
        state: this.stateSnapshot(),
      });
    } catch {
      // The session may already be gone.
    }
  }

  private sendState(): void {
    try {
      this.send({
        type: 'endpoint',
        action: 'state',
        session: this.sessionId,
        state: this.stateSnapshot(),
      });
    } catch {
      // The session may already be gone.
    }
  }

  private sessionContext(): EndpointAdapterSessionContext {
    return {
      sessionId: this.sessionId,
      limits: this.policy.limits,
      callbacks: this.callbacks,
    };
  }

  private callContext(signal: AbortSignal): EndpointAdapterCallContext {
    return {
      sessionId: this.sessionId,
      limits: this.policy.limits,
      signal,
      callbacks: this.callbacks,
      checkFetch: (url, method) => matchHttpFetchGrant(this.policy.grants, url, method),
    };
  }

  private async ensureAdapterSession(): Promise<void> {
    if (!this.adapter || !this.adapter.openSession) return;
    if (this.adapterOpened) return;
    this.adapterOpenTask ??= Promise.resolve(this.adapter.openSession(this.sessionContext())).then(() => {
      this.adapterOpened = true;
    });
    await this.adapterOpenTask;
  }

  private requireAdapter<K extends keyof EndpointHostAdapter>(name: K): NonNullable<EndpointHostAdapter[K]> {
    if (!this.adapter || typeof this.adapter[name] !== 'function')
      throw new EndpointError('unsupported', `This host does not support ${String(name)}`);
    const method = this.adapter[name] as (...args: any[]) => any;
    return method.bind(this.adapter) as NonNullable<EndpointHostAdapter[K]>;
  }

  private checkResourceLimit(): void {
    if (this.handles.size >= this.policy.limits.maxSessionResources)
      throw new EndpointError('limit', 'The session endpoint resource limit was reached');
  }

  private openHandle(family: HandleFamily, record: HandleRecord, extra: Record<string, unknown> = {}): string {
    this.checkResourceLimit();
    const handle = this.handles.allocate(family, record);
    this.openedCount += 1;
    this.emit('endpoint-open', { family, handle, ...extra });
    return handle;
  }

  private closeHandle(handle: string, known?: HandleRecord): HandleRecord | null {
    const record = known ?? this.handles.remove(handle);
    if (!record) return null;
    if (known) this.handles.remove(handle);
    this.closedHandles.set(handle, record.family);
    if (this.closedHandles.size > 1024) {
      const oldest = this.closedHandles.keys().next().value;
      if (oldest !== undefined) this.closedHandles.delete(oldest);
    }
    this.closedCount += 1;
    this.emit('endpoint-close', { family: record.family, handle });
    return record;
  }

  private handleAdapterClosed(adapterId: string): void {
    for (const family of ['http-request', 'net-connection'] as const) {
      const handle = this.handles.findByAdapterId(family, adapterId);
      if (!handle) continue;
      this.closeHandle(handle);
      this.sendState();
      return;
    }
  }

  private async execute(op: string, args: unknown[], signal: AbortSignal): Promise<EndpointResult<any>> {
    const ctx = this.callContext(signal);
    const limits = this.policy.limits;
    switch (op) {
      case 'http.listen': {
        const options = parseJsonObject(args[1], 'optionsJson');
        const tls = parseTlsName(options);
        const { host, port } = parseHostPort(args[0], { allowWildcard: true });
        const listen = this.requireAdapter('httpListen');
        await this.ensureAdapterSession();
        const result = await listen({ host: host === '*' ? '0.0.0.0' : host, port, tls }, ctx);
        const handle = this.openHandle(
          'http-server',
          {
            family: 'http-server',
            adapterId: String(result.id),
            address: String(result.address ?? host),
            port: Number(result.port ?? port),
            tls: Boolean(result.tls),
          },
          {
            address: String(result.address ?? host),
            port: Number(result.port ?? port),
          },
        );
        return ok(handle);
      }
      case 'http.info': {
        const record = this.handles.get(args[0], 'http-server');
        return ok({
          handle: String(args[0]),
          address: record.address,
          port: record.port,
          tls: record.tls,
        });
      }
      case 'http.accept': {
        const record = this.handles.get(args[0], 'http-server');
        const timeoutMs = toNumber(args[1] ?? 0, 'timeoutMs', {
          min: 0,
          integer: true,
        });
        this.checkResourceLimit();
        const accept = this.requireAdapter('httpAccept');
        await this.ensureAdapterSession();
        const result = await accept({ server: String(record.adapterId), timeoutMs }, ctx);
        if (!result) return fail('timeout', 'No request arrived before the timeout');
        const body = result.body instanceof Uint8Array ? result.body : new Uint8Array(result.body ?? []);
        if (body.length > limits.maxRequestBodyBytes)
          throw new EndpointError('limit', 'The request body exceeds the session limit');
        this.bytesIn += body.length;
        const info = normalizeInfo(result.info);
        const handle = this.openHandle(
          'http-request',
          {
            family: 'http-request',
            adapterId: String(result.id),
            info,
            body,
            serverHandle: String(args[0]),
          },
          { remoteAddress: info.remoteAddress },
        );
        return ok(handle);
      }
      case 'http.requestInfo': {
        const record = this.handles.get(args[0], 'http-request');
        return ok({ ...record.info });
      }
      case 'http.body': {
        const record = this.handles.get(args[0], 'http-request');
        const encoding = parseEncoding(args[1]);
        return ok(encodeBytes(record.body, encoding));
      }
      case 'http.respond': {
        const record = this.handles.get(args[0], 'http-request');
        const status = toNumber(args[1] ?? 200, 'status', {
          min: 100,
          max: 599,
          integer: true,
        });
        const headers = parseHeaders(args[2], 'headersJson');
        this.checkHeaders(headers);
        const encoding = parseEncoding(args[4]);
        const body = decodeText(args[3], encoding);
        if (body.length > limits.maxResponseBodyBytes)
          throw new EndpointError('limit', 'The response body exceeds the session limit');
        const respond = this.requireAdapter('httpRespond');
        await this.ensureAdapterSession();
        try {
          await respond(
            {
              request: String(record.adapterId),
              status,
              headers,
              body,
              close: this.drainingFlag,
            },
            ctx,
          );
        } catch (error) {
          this.closeHandle(String(args[0]), record);
          throw error;
        }
        this.bytesOut += body.length;
        this.closeHandle(String(args[0]), record);
        return ok(null);
      }
      case 'http.close': {
        const record = this.handles.get(args[0], 'http-server');
        const close = this.requireAdapter('httpClose');
        await this.ensureAdapterSession();
        await close({ server: String(record.adapterId) }, ctx);
        this.closeHandle(String(args[0]), record);
        return ok(null);
      }
      case 'http.fetch': {
        const method = String(args[0] ?? '')
          .trim()
          .toUpperCase();
        if (!/^[A-Z]+$/.test(method)) throw new EndpointError('invalid', 'HTTP method must be letters');
        const urlText = toStringArg(args[1], 'url');
        const headers = parseHeaders(args[2], 'headersJson');
        this.checkHeaders(headers);
        const encoding = parseEncoding(args[4]);
        const body = decodeText(args[3], encoding);
        if (body.length > limits.maxRequestBodyBytes)
          throw new EndpointError('limit', 'The request body exceeds the session limit');
        const fetch = this.requireAdapter('httpFetch');
        await this.ensureAdapterSession();
        const result = await fetch(
          {
            method,
            url: urlText,
            headers,
            body: body.length > 0 ? body : null,
            timeoutMs: limits.httpTimeoutMs,
          },
          ctx,
        );
        const responseHeaders = normalizeHeaders(result.headers);
        this.checkHeaders(responseHeaders);
        const responseBody = result.body instanceof Uint8Array ? result.body : new Uint8Array(result.body ?? []);
        if (responseBody.length > limits.maxResponseBodyBytes)
          throw new EndpointError('limit', 'The response body exceeds the session limit');
        const status = toNumber(result.status, 'status', {
          min: 100,
          max: 599,
          integer: true,
        });
        this.bytesOut += body.length;
        this.bytesIn += responseBody.length;
        const handle = this.openHandle('http-response', {
          family: 'http-response',
          status,
          headers: responseHeaders,
          url: String(result.url ?? urlText),
          body: responseBody,
        });
        return ok(handle);
      }
      case 'http.responseInfo': {
        const record = this.handles.get(args[0], 'http-response');
        return ok({
          status: record.status,
          headers: record.headers,
          url: record.url,
          bytes: record.body.length,
        });
      }
      case 'http.responseBody': {
        const record = this.handles.get(args[0], 'http-response');
        const encoding = parseEncoding(args[1]);
        return ok(encodeBytes(record.body, encoding));
      }
      case 'http.release': {
        this.handles.get(args[0], 'http-response');
        this.closeHandle(String(args[0]));
        return ok(null);
      }
      case 'net.listen': {
        const options = parseJsonObject(args[1], 'optionsJson');
        const tls = parseTlsName(options);
        const { host, port } = parseHostPort(args[0], { allowWildcard: true });
        const listen = this.requireAdapter('netListen');
        await this.ensureAdapterSession();
        const result = await listen({ host: host === '*' ? '0.0.0.0' : host, port, tls }, ctx);
        const handle = this.openHandle(
          'net-server',
          {
            family: 'net-server',
            adapterId: String(result.id),
            address: String(result.address ?? host),
            port: Number(result.port ?? port),
            tls: Boolean(result.tls),
          },
          {
            address: String(result.address ?? host),
            port: Number(result.port ?? port),
          },
        );
        return ok(handle);
      }
      case 'net.info': {
        const record = this.handles.get(args[0], 'net-server');
        return ok({
          handle: String(args[0]),
          address: record.address,
          port: record.port,
          tls: record.tls,
        });
      }
      case 'net.accept': {
        const record = this.handles.get(args[0], 'net-server');
        const timeoutMs = toNumber(args[1] ?? 0, 'timeoutMs', {
          min: 0,
          integer: true,
        });
        this.checkResourceLimit();
        const accept = this.requireAdapter('netAccept');
        await this.ensureAdapterSession();
        const result = await accept({ server: String(record.adapterId), timeoutMs }, ctx);
        if (!result) return fail('timeout', 'No connection arrived before the timeout');
        const handle = this.openHandle('net-connection', {
          family: 'net-connection',
          adapterId: String(result.id),
        });
        return ok(handle);
      }
      case 'net.connect': {
        const options = parseJsonObject(args[1], 'optionsJson');
        const rawTls = options.tls;
        let tls: true | string | null;
        if (rawTls === undefined || rawTls === null || rawTls === false) tls = null;
        else if (rawTls === true) tls = true;
        else if (typeof rawTls === 'string' && rawTls.trim() !== '') tls = rawTls;
        else throw new EndpointError('invalid', 'The "tls" option must be true, false, or a credential name');
        const { host, port } = parseHostPort(args[0]);
        if (port === 0) throw new EndpointError('invalid', 'Connection port must be between 1 and 65535');
        const { allowPrivate } = matchNetConnectGrant(this.policy.grants, tls ? 'tls' : 'tcp', host, port);
        this.checkResourceLimit();
        const connect = this.requireAdapter('netConnect');
        await this.ensureAdapterSession();
        const result = await connect({ host, port, tls, allowPrivate }, ctx);
        const handle = this.openHandle('net-connection', {
          family: 'net-connection',
          adapterId: String(result.id),
        });
        return ok(handle);
      }
      case 'net.read': {
        const record = this.handles.get(args[0], 'net-connection');
        let maxBytes = Number(args[1] ?? 0);
        if (args[1] === undefined || args[1] === null || maxBytes === 0) maxBytes = limits.maxReadBytes;
        if (!Number.isInteger(maxBytes) || maxBytes < 1)
          throw new EndpointError('invalid', 'maxBytes must be a positive integer');
        if (maxBytes > limits.maxReadBytes)
          throw new EndpointError('limit', `maxBytes cannot exceed ${limits.maxReadBytes}`);
        const timeoutMs = toNumber(args[2] ?? 0, 'timeoutMs', {
          min: 0,
          integer: true,
        });
        const encoding = parseEncoding(args[3]);
        const read = this.requireAdapter('netRead');
        await this.ensureAdapterSession();
        const data = await read({ connection: String(record.adapterId), maxBytes, timeoutMs }, ctx);
        if (data === null) {
          this.closeHandle(String(args[0]), record);
          return ok(null);
        }
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        if (bytes.length > maxBytes) throw new EndpointError('limit', 'The socket returned too many bytes');
        this.bytesIn += bytes.length;
        return ok(encodeBytes(bytes, encoding));
      }
      case 'net.write': {
        const record = this.handles.get(args[0], 'net-connection');
        const encoding = parseEncoding(args[2]);
        const data = decodeText(args[1], encoding);
        if (data.length > limits.maxWriteBytes)
          throw new EndpointError('limit', 'The socket write exceeds the session limit');
        const write = this.requireAdapter('netWrite');
        await this.ensureAdapterSession();
        await write({ connection: String(record.adapterId), data }, ctx);
        this.bytesOut += data.length;
        return ok(null);
      }
      case 'net.close': {
        const handle = String(args[0] ?? '');
        let record: HandleRecord;
        try {
          record = this.handles.get(handle, 'net-connection');
        } catch (error) {
          // A read at end of stream closes the connection handle. Closing it
          // again is safe and should not report an endpoint error.
          if (this.closedHandles.get(handle) === 'net-connection') return ok(null);
          throw error;
        }
        const close = this.requireAdapter('netClose');
        await this.ensureAdapterSession();
        await close({ connection: String(record.adapterId) }, ctx);
        this.closeHandle(handle, record);
        return ok(null);
      }
      case 'net.closeServer': {
        const record = this.handles.get(args[0], 'net-server');
        const close = this.requireAdapter('netCloseServer');
        await this.ensureAdapterSession();
        await close({ server: String(record.adapterId) }, ctx);
        this.closeHandle(String(args[0]), record);
        return ok(null);
      }
      case 'fs.read': {
        const mount = String(args[0] ?? '');
        const path = String(args[1] ?? '');
        const encoding = parseEncoding(args[2]);
        let bytes: Uint8Array;
        if (mount === 'project') {
          bytes = this.projectRead(path);
        } else {
          const read = this.requireAdapter('fsRead');
          await this.ensureAdapterSession();
          const data = await read({ mount, path }, ctx);
          bytes = data instanceof Uint8Array ? data : new Uint8Array(data ?? []);
          if (bytes.length > limits.maxFileBytes) throw new EndpointError('limit', 'The file exceeds the size limit');
        }
        this.bytesIn += bytes.length;
        return ok(encodeBytes(bytes, encoding));
      }
      case 'fs.write': {
        const mount = String(args[0] ?? '');
        const path = String(args[1] ?? '');
        const encoding = parseEncoding(args[3]);
        const data = decodeText(args[2], encoding);
        if (data.length > limits.maxFileBytes) throw new EndpointError('limit', 'The file exceeds the size limit');
        if (mount === 'project') throw new EndpointError('denied', 'The project mount is read-only');
        const write = this.requireAdapter('fsWrite');
        await this.ensureAdapterSession();
        await write({ mount, path, data }, ctx);
        this.bytesOut += data.length;
        return ok(null);
      }
      case 'fs.list': {
        const mount = String(args[0] ?? '');
        const path = String(args[1] ?? '');
        let entries: EndpointFileEntry[];
        if (mount === 'project') {
          entries = this.projectList(path);
        } else {
          const list = this.requireAdapter('fsList');
          await this.ensureAdapterSession();
          const result = await list({ mount, path, maxEntries: limits.maxListEntries }, ctx);
          entries = Array.isArray(result) ? result : [];
          if (entries.length > limits.maxListEntries)
            throw new EndpointError('limit', 'The directory listing exceeds the session limit');
        }
        return ok(entries);
      }
      case 'fs.stat': {
        const mount = String(args[0] ?? '');
        const path = String(args[1] ?? '');
        if (mount === 'project') return ok(this.projectStat(path));
        const stat = this.requireAdapter('fsStat');
        await this.ensureAdapterSession();
        return ok(await stat({ mount, path }, ctx));
      }
      case 'fs.mkdir': {
        const mount = String(args[0] ?? '');
        const path = String(args[1] ?? '');
        const options = parseJsonObject(args[2], 'optionsJson');
        if (mount === 'project') throw new EndpointError('denied', 'The project mount is read-only');
        const mkdir = this.requireAdapter('fsMkdir');
        await this.ensureAdapterSession();
        await mkdir({ mount, path, recursive: Boolean(options.recursive) }, ctx);
        return ok(null);
      }
      case 'fs.remove': {
        const mount = String(args[0] ?? '');
        const path = String(args[1] ?? '');
        const options = parseJsonObject(args[2], 'optionsJson');
        if (mount === 'project') throw new EndpointError('denied', 'The project mount is read-only');
        const remove = this.requireAdapter('fsRemove');
        await this.ensureAdapterSession();
        await remove({ mount, path, recursive: Boolean(options.recursive) }, ctx);
        return ok(null);
      }
      case 'fs.rename': {
        const mount = String(args[0] ?? '');
        const from = String(args[1] ?? '');
        const to = String(args[2] ?? '');
        if (mount === 'project') throw new EndpointError('denied', 'The project mount is read-only');
        const rename = this.requireAdapter('fsRename');
        await this.ensureAdapterSession();
        await rename({ mount, from, to }, ctx);
        return ok(null);
      }
      case 'host.call': {
        const name = String(args[0] ?? '').trim();
        const method = String(args[1] ?? '').trim();
        if (!name || !method) throw new EndpointError('invalid', 'Endpoint name and method are required');
        const argsText = args[2] === undefined || args[2] === null || args[2] === '' ? '{}' : String(args[2]);
        if (encoder.encode(argsText).length > limits.maxHostPayloadBytes)
          throw new EndpointError('limit', 'The custom endpoint payload exceeds the session limit');
        const parsedArgs = parseJson(argsText, '{}');
        const call = this.requireAdapter('hostCall');
        await this.ensureAdapterSession();
        const raw = await this.withTimeout(
          Promise.resolve(call({ name, method, args: parsedArgs }, ctx)),
          limits.hostTimeoutMs,
        );
        const serialized = JSON.stringify(raw === undefined ? null : raw);
        if (typeof serialized !== 'string')
          throw new EndpointError('invalid', 'The custom endpoint returned a non-JSON value');
        if (encoder.encode(serialized).length > limits.maxHostPayloadBytes)
          throw new EndpointError('limit', 'The custom endpoint result exceeds the session limit');
        return ok(JSON.parse(serialized));
      }
      default:
        throw new EndpointError('invalid', `Unknown endpoint operation ${JSON.stringify(op)}`);
    }
  }

  private withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
    if (!(timeoutMs > 0)) return work;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new EndpointError('timeout', 'The operation timed out'));
      }, timeoutMs);
      work.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  private checkHeaders(headers: EndpointHeaders): void {
    if (headerCount(headers) > this.policy.limits.maxHttpHeaders) throw new EndpointError('limit', 'Too many headers');
    if (headerBytes(headers) > this.policy.limits.maxHeaderBytes)
      throw new EndpointError('limit', 'Headers are too large');
  }

  private normalizeMountPath(pathText: string): string {
    if (String(pathText).includes('\0')) throw new EndpointError('invalid', 'The path contains a null byte');
    const segments: string[] = [];
    for (const segment of String(pathText).split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') throw new EndpointError('invalid', 'The path escapes the mount');
      segments.push(segment);
    }
    return `/${segments.join('/')}`;
  }

  private requireProjectFs(): ProjectFs {
    if (!this.projectFs) throw new EndpointError('unsupported', 'No project files are available');
    return this.projectFs;
  }

  private projectRead(pathText: string): Uint8Array {
    const fs = this.requireProjectFs();
    const path = this.normalizeMountPath(pathText);
    const stat = fs.stat(path);
    if (!stat) throw new EndpointError('invalid', 'File not found');
    if (stat.isDirectory) throw new EndpointError('invalid', 'The path is a directory');
    if (stat.size > this.policy.limits.maxFileBytes)
      throw new EndpointError('limit', 'The file exceeds the size limit');
    try {
      return fs.readBytes(path);
    } catch (error: any) {
      throw new EndpointError('invalid', String(error?.message ?? 'Could not read the file'));
    }
  }

  private projectStat(pathText: string) {
    const fs = this.requireProjectFs();
    const path = this.normalizeMountPath(pathText);
    const stat = fs.stat(path);
    if (!stat) throw new EndpointError('invalid', 'File not found');
    return {
      type: stat.isDirectory ? ('directory' as const) : ('file' as const),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }

  private projectList(pathText: string): EndpointFileEntry[] {
    const fs = this.requireProjectFs();
    const path = this.normalizeMountPath(pathText);
    const stat = fs.stat(path);
    if (!stat) throw new EndpointError('invalid', 'Directory not found');
    if (!stat.isDirectory) throw new EndpointError('invalid', 'The path is not a directory');
    const children = fs.list(path);
    if (children.length > this.policy.limits.maxListEntries)
      throw new EndpointError('limit', 'The directory listing exceeds the session limit');
    return children.map((child) => {
      const childStat = fs.stat(child);
      const relative = child.replace(/^\/+/, '');
      const segments = relative.split('/');
      return {
        path: relative,
        name: segments[segments.length - 1] ?? relative,
        type: childStat?.isDirectory ? 'directory' : 'file',
        size: childStat?.size ?? 0,
      };
    });
  }

  private async handleStop(id: number): Promise<void> {
    if (this.stoppedFlag) {
      this.sendReply(id, ok(null));
      return;
    }
    try {
      await this.performStop();
      this.sendReply(id, ok(null));
    } catch (error) {
      this.sendReply(id, this.resultFromError(error));
    }
  }

  private performStop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.stopTask = (async () => {
      if (this.closedFlag) return;
      this.drainingFlag = true;
      this.emit('endpoint-stop', {});
      this.sendState();
      const servers = this.handles
        .entries()
        .filter(([, record]) => record.family === 'http-server' || record.family === 'net-server');
      const signal = new AbortController().signal;
      for (const [handle, record] of servers) {
        try {
          await this.ensureAdapterSession();
          if (record.family === 'http-server' && this.adapter?.httpClose) {
            await this.adapter.httpClose({ server: String(record.adapterId) }, this.callContext(signal));
          } else if (record.family === 'net-server' && this.adapter?.netCloseServer) {
            await this.adapter.netCloseServer({ server: String(record.adapterId) }, this.callContext(signal));
          }
        } catch {
          // Closing a listener during shutdown is best effort.
        }
        this.closeHandle(handle, record);
      }
      if (this.adapter?.drainSession) {
        try {
          await this.ensureAdapterSession();
          await this.adapter.drainSession(this.sessionContext(), this.drainTimeout);
        } catch (error) {
          const mapped = errorOf(error);
          this.recordError('session.drain', mapped.code, mapped.message);
        }
      }
      await this.finishClose();
      this.stoppedFlag = true;
      this.sendState();
    })();
    return this.stopTask;
  }

  private async closeAdapterSessionOnce(): Promise<void> {
    if (!this.adapter || this.adapterClosed) return;
    this.adapterClosed = true;
    const adapter = this.adapter;
    const ctx = this.callContext(new AbortController().signal);
    try {
      if (this.adapterOpened && adapter.closeSession) {
        await adapter.closeSession(this.sessionContext());
        return;
      }
      if (adapter.closeSession) {
        await adapter.closeSession(this.sessionContext());
        return;
      }
      const entries = this.handles.entries();
      for (const [, record] of entries) {
        try {
          if (record.family === 'http-server' && adapter.httpClose)
            await adapter.httpClose({ server: String(record.adapterId) }, ctx);
          else if (record.family === 'net-server' && adapter.netCloseServer)
            await adapter.netCloseServer({ server: String(record.adapterId) }, ctx);
          else if (record.family === 'http-request' && adapter.httpCancel)
            await adapter.httpCancel({ request: String(record.adapterId) }, ctx);
          else if (record.family === 'net-connection' && adapter.netClose)
            await adapter.netClose({ connection: String(record.adapterId) }, ctx);
        } catch {
          // Best effort release for custom adapters without closeSession.
        }
      }
    } catch {
      // Shutdown must still finish.
    }
  }

  private async finishClose(): Promise<void> {
    for (const [, pending] of this.pending) pending.abort.abort();
    await this.closeAdapterSessionOnce();
    for (const [handle, record] of this.handles.clear()) {
      this.closedCount += 1;
      this.emit('endpoint-close', { family: record.family, handle });
    }
    this.stoppedFlag = true;
    this.sendState();
  }

  /** Force close the session (task end, abort or outer timeout). */
  close(): Promise<EndpointSummary> {
    if (this.closeTask) return this.closeTask;
    this.closedFlag = true;
    this.closeTask = (async () => {
      await this.finishClose();
      return this.stats;
    })();
    return this.closeTask;
  }
}
