export const __rspack_esm_ids = ["dist_runtime_web_index_js"];
export const __webpack_modules__ = {
"./dist/run/endpoints/broker.js"(__unused_rspack___webpack_module__, __webpack_exports__, __webpack_require__) {
__webpack_require__.r(__webpack_exports__);
__webpack_require__.d(__webpack_exports__, {
  EndpointBroker: () => (EndpointBroker)
});
/* import */ var _address_js__rspack_import_4 = /*#__PURE__*/ __webpack_require__("./dist/run/endpoints/address.js");
/* import */ var _handles_js__rspack_import_1 = /*#__PURE__*/ __webpack_require__("./dist/run/endpoints/handles.js");
/* import */ var _grants_js__rspack_import_3 = /*#__PURE__*/ __webpack_require__("./dist/run/endpoints/grants.js");
/* import */ var _result_js__rspack_import_2 = /*#__PURE__*/ __webpack_require__("./dist/run/endpoints/result.js");
/* import */ var _types_js__rspack_import_0 = /*#__PURE__*/ __webpack_require__("./dist/run/endpoints/types.js");





const NEW_WORK_OPS = new Set(['http.listen', 'net.listen', 'net.connect', 'http.fetch', 'http.accept', 'net.accept']);
const encoder = new TextEncoder();
function parseTlsName(options) {
    if (options.tls === undefined || options.tls === null || options.tls === false)
        return undefined;
    if (typeof options.tls !== 'string' || options.tls.trim() === '')
        throw new _types_js__rspack_import_0.EndpointError('invalid', 'The "tls" option must be a credential name');
    return options.tls;
}
function normalizeHeaders(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return {};
    return value;
}
function normalizeInfo(value) {
    return {
        method: String(value?.method ?? 'GET'),
        url: String(value?.url ?? '/'),
        path: String(value?.path ?? '/'),
        headers: normalizeHeaders(value?.headers),
        remoteAddress: String(value?.remoteAddress ?? ''),
    };
}
class EndpointBroker {
    sessionId;
    policy;
    adapter;
    projectFs;
    onEvent;
    send;
    drainTimeout;
    handles = new _handles_js__rspack_import_1.EndpointHandleTable();
    closedHandles = new Map();
    pending = new Map();
    openedCount = 0;
    closedCount = 0;
    bytesIn = 0;
    bytesOut = 0;
    errors = [];
    drainingFlag = false;
    stoppedFlag = false;
    closedFlag = false;
    adapterOpenTask = null;
    adapterOpened = false;
    adapterClosed = false;
    stopTask = null;
    closeTask = null;
    callbacks;
    constructor(options) {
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
    get stats() {
        return {
            opened: this.openedCount,
            closed: this.closedCount,
            open: this.handles.size,
            bytesIn: this.bytesIn,
            bytesOut: this.bytesOut,
            errors: this.errors.map((entry) => ({ ...entry })),
        };
    }
    stateSnapshot() {
        let active = 0;
        for (const [, record] of this.handles.entries()) {
            if (record.family === 'http-request' || record.family === 'net-connection')
                active += 1;
        }
        return {
            open: this.handles.size,
            active,
            draining: this.drainingFlag,
            stopped: this.stoppedFlag,
        };
    }
    handleMessage(raw) {
        if (!raw || typeof raw !== 'object')
            return;
        const message = raw;
        if (message.type !== 'endpoint' || message.session !== this.sessionId)
            return;
        if (message.action === 'local-error') {
            const code = String(message.code ?? 'invalid');
            if (this.shouldRecord(code))
                this.recordError(String(message.operation ?? 'endpoint'), code, String(message.message ?? ''));
            return;
        }
        if (message.action !== 'call')
            return;
        if (!Number.isInteger(message.id))
            return;
        const args = Array.isArray(message.args) ? message.args : [];
        void this.dispatchCall({
            ...message,
            args,
            op: String(message.op ?? ''),
        });
    }
    async dispatchCall(message) {
        const { id, op } = message;
        if (op === '$stop') {
            await this.handleStop(id);
            return;
        }
        if (this.closedFlag || this.stoppedFlag) {
            this.sendReply(id, _result_js__rspack_import_2.fail('closed', 'The run session has ended'));
            return;
        }
        if (this.drainingFlag && NEW_WORK_OPS.has(op)) {
            this.sendReply(id, _result_js__rspack_import_2.fail('closed', 'The service is stopping'));
            return;
        }
        const abort = new AbortController();
        this.pending.set(id, { abort, op });
        let result;
        try {
            const grantError = _grants_js__rspack_import_3.checkPolicyCall(this.policy, op, message.args);
            if (grantError) {
                result = _result_js__rspack_import_2.fail(grantError.code, grantError.message);
            }
            else {
                const work = this.execute(op, message.args, abort.signal);
                result = await this.raceAbort(work, abort.signal);
            }
        }
        catch (error) {
            result = this.resultFromError(error);
        }
        finally {
            this.pending.delete(id);
        }
        if (!result.ok && this.shouldRecord(result.error.code))
            this.recordError(op, result.error.code, result.error.message);
        this.sendReply(id, result);
    }
    resultFromError(error) {
        const mapped = _result_js__rspack_import_2.errorOf(error);
        return _result_js__rspack_import_2.fail(mapped.code, mapped.message);
    }
    raceAbort(work, signal) {
        if (signal.aborted)
            return Promise.reject(new _types_js__rspack_import_0.EndpointError('closed', 'The endpoint operation was closed'));
        return new Promise((resolve, reject) => {
            const onAbort = () => reject(new _types_js__rspack_import_0.EndpointError('closed', 'The endpoint operation was closed'));
            signal.addEventListener('abort', onAbort, { once: true });
            work.then((value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            }, (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
    }
    shouldRecord(code) {
        return (code === 'denied' || code === 'unsupported' || code === 'invalid' || code === 'limit' || code === 'unavailable');
    }
    recordError(operation, code, message) {
        const short = String(message ?? '').slice(0, 240);
        if (this.errors.length < 50)
            this.errors.push({ operation, code, message: short });
        this.emit(code === 'denied' ? 'endpoint-denied' : 'endpoint-error', {
            operation,
            code,
            message: short,
        });
    }
    emit(event, data) {
        if (!this.onEvent)
            return;
        try {
            this.onEvent({ event, ...data });
        }
        catch {
            // Observers must not break endpoint work.
        }
    }
    sendReply(id, result) {
        try {
            this.send({
                type: 'endpoint',
                action: 'reply',
                session: this.sessionId,
                id,
                result,
                state: this.stateSnapshot(),
            });
        }
        catch {
            // The session may already be gone.
        }
    }
    sendState() {
        try {
            this.send({
                type: 'endpoint',
                action: 'state',
                session: this.sessionId,
                state: this.stateSnapshot(),
            });
        }
        catch {
            // The session may already be gone.
        }
    }
    sessionContext() {
        return {
            sessionId: this.sessionId,
            limits: this.policy.limits,
            callbacks: this.callbacks,
        };
    }
    callContext(signal) {
        return {
            sessionId: this.sessionId,
            limits: this.policy.limits,
            signal,
            callbacks: this.callbacks,
            checkFetch: (url, method) => _grants_js__rspack_import_3.matchHttpFetchGrant(this.policy.grants, url, method),
        };
    }
    async ensureAdapterSession() {
        if (!this.adapter || !this.adapter.openSession)
            return;
        if (this.adapterOpened)
            return;
        this.adapterOpenTask ??= Promise.resolve(this.adapter.openSession(this.sessionContext())).then(() => {
            this.adapterOpened = true;
        });
        await this.adapterOpenTask;
    }
    requireAdapter(name) {
        if (!this.adapter || typeof this.adapter[name] !== 'function')
            throw new _types_js__rspack_import_0.EndpointError('unsupported', `This host does not support ${String(name)}`);
        const method = this.adapter[name];
        return method.bind(this.adapter);
    }
    checkResourceLimit() {
        if (this.handles.size >= this.policy.limits.maxSessionResources)
            throw new _types_js__rspack_import_0.EndpointError('limit', 'The session endpoint resource limit was reached');
    }
    openHandle(family, record, extra = {}) {
        this.checkResourceLimit();
        const handle = this.handles.allocate(family, record);
        this.openedCount += 1;
        this.emit('endpoint-open', { family, handle, ...extra });
        return handle;
    }
    closeHandle(handle, known) {
        const record = known ?? this.handles.remove(handle);
        if (!record)
            return null;
        if (known)
            this.handles.remove(handle);
        this.closedHandles.set(handle, record.family);
        if (this.closedHandles.size > 1024) {
            const oldest = this.closedHandles.keys().next().value;
            if (oldest !== undefined)
                this.closedHandles.delete(oldest);
        }
        this.closedCount += 1;
        this.emit('endpoint-close', { family: record.family, handle });
        return record;
    }
    handleAdapterClosed(adapterId) {
        for (const family of ['http-request', 'net-connection']) {
            const handle = this.handles.findByAdapterId(family, adapterId);
            if (!handle)
                continue;
            this.closeHandle(handle);
            this.sendState();
            return;
        }
    }
    async execute(op, args, signal) {
        const ctx = this.callContext(signal);
        const limits = this.policy.limits;
        switch (op) {
            case 'http.listen': {
                const options = _result_js__rspack_import_2.parseJsonObject(args[1], 'optionsJson');
                const tls = parseTlsName(options);
                const { host, port } = _address_js__rspack_import_4.parseHostPort(args[0], { allowWildcard: true });
                const listen = this.requireAdapter('httpListen');
                await this.ensureAdapterSession();
                const result = await listen({ host: host === '*' ? '0.0.0.0' : host, port, tls }, ctx);
                const handle = this.openHandle('http-server', {
                    family: 'http-server',
                    adapterId: String(result.id),
                    address: String(result.address ?? host),
                    port: Number(result.port ?? port),
                    tls: Boolean(result.tls),
                }, {
                    address: String(result.address ?? host),
                    port: Number(result.port ?? port),
                });
                return _result_js__rspack_import_2.ok(handle);
            }
            case 'http.info': {
                const record = this.handles.get(args[0], 'http-server');
                return _result_js__rspack_import_2.ok({
                    handle: String(args[0]),
                    address: record.address,
                    port: record.port,
                    tls: record.tls,
                });
            }
            case 'http.accept': {
                const record = this.handles.get(args[0], 'http-server');
                const timeoutMs = _result_js__rspack_import_2.toNumber(args[1] ?? 0, 'timeoutMs', {
                    min: 0,
                    integer: true,
                });
                this.checkResourceLimit();
                const accept = this.requireAdapter('httpAccept');
                await this.ensureAdapterSession();
                const result = await accept({ server: String(record.adapterId), timeoutMs }, ctx);
                if (!result)
                    return _result_js__rspack_import_2.fail('timeout', 'No request arrived before the timeout');
                const body = result.body instanceof Uint8Array ? result.body : new Uint8Array(result.body ?? []);
                if (body.length > limits.maxRequestBodyBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The request body exceeds the session limit');
                this.bytesIn += body.length;
                const info = normalizeInfo(result.info);
                const handle = this.openHandle('http-request', {
                    family: 'http-request',
                    adapterId: String(result.id),
                    info,
                    body,
                    serverHandle: String(args[0]),
                }, { remoteAddress: info.remoteAddress });
                return _result_js__rspack_import_2.ok(handle);
            }
            case 'http.requestInfo': {
                const record = this.handles.get(args[0], 'http-request');
                return _result_js__rspack_import_2.ok({ ...record.info });
            }
            case 'http.body': {
                const record = this.handles.get(args[0], 'http-request');
                const encoding = _result_js__rspack_import_2.parseEncoding(args[1]);
                return _result_js__rspack_import_2.ok(_result_js__rspack_import_2.encodeBytes(record.body, encoding));
            }
            case 'http.respond': {
                const record = this.handles.get(args[0], 'http-request');
                const status = _result_js__rspack_import_2.toNumber(args[1] ?? 200, 'status', {
                    min: 100,
                    max: 599,
                    integer: true,
                });
                const headers = _result_js__rspack_import_2.parseHeaders(args[2], 'headersJson');
                this.checkHeaders(headers);
                const encoding = _result_js__rspack_import_2.parseEncoding(args[4]);
                const body = _result_js__rspack_import_2.decodeText(args[3], encoding);
                if (body.length > limits.maxResponseBodyBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The response body exceeds the session limit');
                const respond = this.requireAdapter('httpRespond');
                await this.ensureAdapterSession();
                try {
                    await respond({
                        request: String(record.adapterId),
                        status,
                        headers,
                        body,
                        close: this.drainingFlag,
                    }, ctx);
                }
                catch (error) {
                    this.closeHandle(String(args[0]), record);
                    throw error;
                }
                this.bytesOut += body.length;
                this.closeHandle(String(args[0]), record);
                return _result_js__rspack_import_2.ok(null);
            }
            case 'http.close': {
                const record = this.handles.get(args[0], 'http-server');
                const close = this.requireAdapter('httpClose');
                await this.ensureAdapterSession();
                await close({ server: String(record.adapterId) }, ctx);
                this.closeHandle(String(args[0]), record);
                return _result_js__rspack_import_2.ok(null);
            }
            case 'http.fetch': {
                const method = String(args[0] ?? '')
                    .trim()
                    .toUpperCase();
                if (!/^[A-Z]+$/.test(method))
                    throw new _types_js__rspack_import_0.EndpointError('invalid', 'HTTP method must be letters');
                const urlText = _result_js__rspack_import_2.toStringArg(args[1], 'url');
                const headers = _result_js__rspack_import_2.parseHeaders(args[2], 'headersJson');
                this.checkHeaders(headers);
                const encoding = _result_js__rspack_import_2.parseEncoding(args[4]);
                const body = _result_js__rspack_import_2.decodeText(args[3], encoding);
                if (body.length > limits.maxRequestBodyBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The request body exceeds the session limit');
                const fetch = this.requireAdapter('httpFetch');
                await this.ensureAdapterSession();
                const result = await fetch({
                    method,
                    url: urlText,
                    headers,
                    body: body.length > 0 ? body : null,
                    timeoutMs: limits.httpTimeoutMs,
                }, ctx);
                const responseHeaders = normalizeHeaders(result.headers);
                this.checkHeaders(responseHeaders);
                const responseBody = result.body instanceof Uint8Array ? result.body : new Uint8Array(result.body ?? []);
                if (responseBody.length > limits.maxResponseBodyBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The response body exceeds the session limit');
                const status = _result_js__rspack_import_2.toNumber(result.status, 'status', {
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
                return _result_js__rspack_import_2.ok(handle);
            }
            case 'http.responseInfo': {
                const record = this.handles.get(args[0], 'http-response');
                return _result_js__rspack_import_2.ok({
                    status: record.status,
                    headers: record.headers,
                    url: record.url,
                    bytes: record.body.length,
                });
            }
            case 'http.responseBody': {
                const record = this.handles.get(args[0], 'http-response');
                const encoding = _result_js__rspack_import_2.parseEncoding(args[1]);
                return _result_js__rspack_import_2.ok(_result_js__rspack_import_2.encodeBytes(record.body, encoding));
            }
            case 'http.release': {
                this.handles.get(args[0], 'http-response');
                this.closeHandle(String(args[0]));
                return _result_js__rspack_import_2.ok(null);
            }
            case 'net.listen': {
                const options = _result_js__rspack_import_2.parseJsonObject(args[1], 'optionsJson');
                const tls = parseTlsName(options);
                const { host, port } = _address_js__rspack_import_4.parseHostPort(args[0], { allowWildcard: true });
                const listen = this.requireAdapter('netListen');
                await this.ensureAdapterSession();
                const result = await listen({ host: host === '*' ? '0.0.0.0' : host, port, tls }, ctx);
                const handle = this.openHandle('net-server', {
                    family: 'net-server',
                    adapterId: String(result.id),
                    address: String(result.address ?? host),
                    port: Number(result.port ?? port),
                    tls: Boolean(result.tls),
                }, {
                    address: String(result.address ?? host),
                    port: Number(result.port ?? port),
                });
                return _result_js__rspack_import_2.ok(handle);
            }
            case 'net.info': {
                const record = this.handles.get(args[0], 'net-server');
                return _result_js__rspack_import_2.ok({
                    handle: String(args[0]),
                    address: record.address,
                    port: record.port,
                    tls: record.tls,
                });
            }
            case 'net.accept': {
                const record = this.handles.get(args[0], 'net-server');
                const timeoutMs = _result_js__rspack_import_2.toNumber(args[1] ?? 0, 'timeoutMs', {
                    min: 0,
                    integer: true,
                });
                this.checkResourceLimit();
                const accept = this.requireAdapter('netAccept');
                await this.ensureAdapterSession();
                const result = await accept({ server: String(record.adapterId), timeoutMs }, ctx);
                if (!result)
                    return _result_js__rspack_import_2.fail('timeout', 'No connection arrived before the timeout');
                const handle = this.openHandle('net-connection', {
                    family: 'net-connection',
                    adapterId: String(result.id),
                });
                return _result_js__rspack_import_2.ok(handle);
            }
            case 'net.connect': {
                const options = _result_js__rspack_import_2.parseJsonObject(args[1], 'optionsJson');
                const rawTls = options.tls;
                let tls;
                if (rawTls === undefined || rawTls === null || rawTls === false)
                    tls = null;
                else if (rawTls === true)
                    tls = true;
                else if (typeof rawTls === 'string' && rawTls.trim() !== '')
                    tls = rawTls;
                else
                    throw new _types_js__rspack_import_0.EndpointError('invalid', 'The "tls" option must be true, false, or a credential name');
                const { host, port } = _address_js__rspack_import_4.parseHostPort(args[0]);
                if (port === 0)
                    throw new _types_js__rspack_import_0.EndpointError('invalid', 'Connection port must be between 1 and 65535');
                const { allowPrivate } = _grants_js__rspack_import_3.matchNetConnectGrant(this.policy.grants, tls ? 'tls' : 'tcp', host, port);
                this.checkResourceLimit();
                const connect = this.requireAdapter('netConnect');
                await this.ensureAdapterSession();
                const result = await connect({ host, port, tls, allowPrivate }, ctx);
                const handle = this.openHandle('net-connection', {
                    family: 'net-connection',
                    adapterId: String(result.id),
                });
                return _result_js__rspack_import_2.ok(handle);
            }
            case 'net.read': {
                const record = this.handles.get(args[0], 'net-connection');
                let maxBytes = Number(args[1] ?? 0);
                if (args[1] === undefined || args[1] === null || maxBytes === 0)
                    maxBytes = limits.maxReadBytes;
                if (!Number.isInteger(maxBytes) || maxBytes < 1)
                    throw new _types_js__rspack_import_0.EndpointError('invalid', 'maxBytes must be a positive integer');
                if (maxBytes > limits.maxReadBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', `maxBytes cannot exceed ${limits.maxReadBytes}`);
                const timeoutMs = _result_js__rspack_import_2.toNumber(args[2] ?? 0, 'timeoutMs', {
                    min: 0,
                    integer: true,
                });
                const encoding = _result_js__rspack_import_2.parseEncoding(args[3]);
                const read = this.requireAdapter('netRead');
                await this.ensureAdapterSession();
                const data = await read({ connection: String(record.adapterId), maxBytes, timeoutMs }, ctx);
                if (data === null) {
                    this.closeHandle(String(args[0]), record);
                    return _result_js__rspack_import_2.ok(null);
                }
                const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
                if (bytes.length > maxBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The socket returned too many bytes');
                this.bytesIn += bytes.length;
                return _result_js__rspack_import_2.ok(_result_js__rspack_import_2.encodeBytes(bytes, encoding));
            }
            case 'net.write': {
                const record = this.handles.get(args[0], 'net-connection');
                const encoding = _result_js__rspack_import_2.parseEncoding(args[2]);
                const data = _result_js__rspack_import_2.decodeText(args[1], encoding);
                if (data.length > limits.maxWriteBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The socket write exceeds the session limit');
                const write = this.requireAdapter('netWrite');
                await this.ensureAdapterSession();
                await write({ connection: String(record.adapterId), data }, ctx);
                this.bytesOut += data.length;
                return _result_js__rspack_import_2.ok(null);
            }
            case 'net.close': {
                const handle = String(args[0] ?? '');
                let record;
                try {
                    record = this.handles.get(handle, 'net-connection');
                }
                catch (error) {
                    // A read at end of stream closes the connection handle. Closing it
                    // again is safe and should not report an endpoint error.
                    if (this.closedHandles.get(handle) === 'net-connection')
                        return _result_js__rspack_import_2.ok(null);
                    throw error;
                }
                const close = this.requireAdapter('netClose');
                await this.ensureAdapterSession();
                await close({ connection: String(record.adapterId) }, ctx);
                this.closeHandle(handle, record);
                return _result_js__rspack_import_2.ok(null);
            }
            case 'net.closeServer': {
                const record = this.handles.get(args[0], 'net-server');
                const close = this.requireAdapter('netCloseServer');
                await this.ensureAdapterSession();
                await close({ server: String(record.adapterId) }, ctx);
                this.closeHandle(String(args[0]), record);
                return _result_js__rspack_import_2.ok(null);
            }
            case 'fs.read': {
                const mount = String(args[0] ?? '');
                const path = String(args[1] ?? '');
                const encoding = _result_js__rspack_import_2.parseEncoding(args[2]);
                let bytes;
                if (mount === 'project') {
                    bytes = this.projectRead(path);
                }
                else {
                    const read = this.requireAdapter('fsRead');
                    await this.ensureAdapterSession();
                    const data = await read({ mount, path }, ctx);
                    bytes = data instanceof Uint8Array ? data : new Uint8Array(data ?? []);
                    if (bytes.length > limits.maxFileBytes)
                        throw new _types_js__rspack_import_0.EndpointError('limit', 'The file exceeds the size limit');
                }
                this.bytesIn += bytes.length;
                return _result_js__rspack_import_2.ok(_result_js__rspack_import_2.encodeBytes(bytes, encoding));
            }
            case 'fs.write': {
                const mount = String(args[0] ?? '');
                const path = String(args[1] ?? '');
                const encoding = _result_js__rspack_import_2.parseEncoding(args[3]);
                const data = _result_js__rspack_import_2.decodeText(args[2], encoding);
                if (data.length > limits.maxFileBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The file exceeds the size limit');
                if (mount === 'project')
                    throw new _types_js__rspack_import_0.EndpointError('denied', 'The project mount is read-only');
                const write = this.requireAdapter('fsWrite');
                await this.ensureAdapterSession();
                await write({ mount, path, data }, ctx);
                this.bytesOut += data.length;
                return _result_js__rspack_import_2.ok(null);
            }
            case 'fs.list': {
                const mount = String(args[0] ?? '');
                const path = String(args[1] ?? '');
                let entries;
                if (mount === 'project') {
                    entries = this.projectList(path);
                }
                else {
                    const list = this.requireAdapter('fsList');
                    await this.ensureAdapterSession();
                    const result = await list({ mount, path, maxEntries: limits.maxListEntries }, ctx);
                    entries = Array.isArray(result) ? result : [];
                    if (entries.length > limits.maxListEntries)
                        throw new _types_js__rspack_import_0.EndpointError('limit', 'The directory listing exceeds the session limit');
                }
                return _result_js__rspack_import_2.ok(entries);
            }
            case 'fs.stat': {
                const mount = String(args[0] ?? '');
                const path = String(args[1] ?? '');
                if (mount === 'project')
                    return _result_js__rspack_import_2.ok(this.projectStat(path));
                const stat = this.requireAdapter('fsStat');
                await this.ensureAdapterSession();
                return _result_js__rspack_import_2.ok(await stat({ mount, path }, ctx));
            }
            case 'fs.mkdir': {
                const mount = String(args[0] ?? '');
                const path = String(args[1] ?? '');
                const options = _result_js__rspack_import_2.parseJsonObject(args[2], 'optionsJson');
                if (mount === 'project')
                    throw new _types_js__rspack_import_0.EndpointError('denied', 'The project mount is read-only');
                const mkdir = this.requireAdapter('fsMkdir');
                await this.ensureAdapterSession();
                await mkdir({ mount, path, recursive: Boolean(options.recursive) }, ctx);
                return _result_js__rspack_import_2.ok(null);
            }
            case 'fs.remove': {
                const mount = String(args[0] ?? '');
                const path = String(args[1] ?? '');
                const options = _result_js__rspack_import_2.parseJsonObject(args[2], 'optionsJson');
                if (mount === 'project')
                    throw new _types_js__rspack_import_0.EndpointError('denied', 'The project mount is read-only');
                const remove = this.requireAdapter('fsRemove');
                await this.ensureAdapterSession();
                await remove({ mount, path, recursive: Boolean(options.recursive) }, ctx);
                return _result_js__rspack_import_2.ok(null);
            }
            case 'fs.rename': {
                const mount = String(args[0] ?? '');
                const from = String(args[1] ?? '');
                const to = String(args[2] ?? '');
                if (mount === 'project')
                    throw new _types_js__rspack_import_0.EndpointError('denied', 'The project mount is read-only');
                const rename = this.requireAdapter('fsRename');
                await this.ensureAdapterSession();
                await rename({ mount, from, to }, ctx);
                return _result_js__rspack_import_2.ok(null);
            }
            case 'host.call': {
                const name = String(args[0] ?? '').trim();
                const method = String(args[1] ?? '').trim();
                if (!name || !method)
                    throw new _types_js__rspack_import_0.EndpointError('invalid', 'Endpoint name and method are required');
                const argsText = args[2] === undefined || args[2] === null || args[2] === '' ? '{}' : String(args[2]);
                if (encoder.encode(argsText).length > limits.maxHostPayloadBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The custom endpoint payload exceeds the session limit');
                const parsedArgs = _result_js__rspack_import_2.parseJson(argsText, '{}');
                const call = this.requireAdapter('hostCall');
                await this.ensureAdapterSession();
                const raw = await this.withTimeout(Promise.resolve(call({ name, method, args: parsedArgs }, ctx)), limits.hostTimeoutMs);
                const serialized = JSON.stringify(raw === undefined ? null : raw);
                if (typeof serialized !== 'string')
                    throw new _types_js__rspack_import_0.EndpointError('invalid', 'The custom endpoint returned a non-JSON value');
                if (encoder.encode(serialized).length > limits.maxHostPayloadBytes)
                    throw new _types_js__rspack_import_0.EndpointError('limit', 'The custom endpoint result exceeds the session limit');
                return _result_js__rspack_import_2.ok(JSON.parse(serialized));
            }
            default:
                throw new _types_js__rspack_import_0.EndpointError('invalid', `Unknown endpoint operation ${JSON.stringify(op)}`);
        }
    }
    withTimeout(work, timeoutMs) {
        if (!(timeoutMs > 0))
            return work;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new _types_js__rspack_import_0.EndpointError('timeout', 'The operation timed out'));
            }, timeoutMs);
            work.then((value) => {
                clearTimeout(timer);
                resolve(value);
            }, (error) => {
                clearTimeout(timer);
                reject(error);
            });
        });
    }
    checkHeaders(headers) {
        if (_result_js__rspack_import_2.headerCount(headers) > this.policy.limits.maxHttpHeaders)
            throw new _types_js__rspack_import_0.EndpointError('limit', 'Too many headers');
        if (_result_js__rspack_import_2.headerBytes(headers) > this.policy.limits.maxHeaderBytes)
            throw new _types_js__rspack_import_0.EndpointError('limit', 'Headers are too large');
    }
    normalizeMountPath(pathText) {
        if (String(pathText).includes('\0'))
            throw new _types_js__rspack_import_0.EndpointError('invalid', 'The path contains a null byte');
        const segments = [];
        for (const segment of String(pathText).split('/')) {
            if (!segment || segment === '.')
                continue;
            if (segment === '..')
                throw new _types_js__rspack_import_0.EndpointError('invalid', 'The path escapes the mount');
            segments.push(segment);
        }
        return `/${segments.join('/')}`;
    }
    requireProjectFs() {
        if (!this.projectFs)
            throw new _types_js__rspack_import_0.EndpointError('unsupported', 'No project files are available');
        return this.projectFs;
    }
    projectRead(pathText) {
        const fs = this.requireProjectFs();
        const path = this.normalizeMountPath(pathText);
        const stat = fs.stat(path);
        if (!stat)
            throw new _types_js__rspack_import_0.EndpointError('invalid', 'File not found');
        if (stat.isDirectory)
            throw new _types_js__rspack_import_0.EndpointError('invalid', 'The path is a directory');
        if (stat.size > this.policy.limits.maxFileBytes)
            throw new _types_js__rspack_import_0.EndpointError('limit', 'The file exceeds the size limit');
        try {
            return fs.readBytes(path);
        }
        catch (error) {
            throw new _types_js__rspack_import_0.EndpointError('invalid', String(error?.message ?? 'Could not read the file'));
        }
    }
    projectStat(pathText) {
        const fs = this.requireProjectFs();
        const path = this.normalizeMountPath(pathText);
        const stat = fs.stat(path);
        if (!stat)
            throw new _types_js__rspack_import_0.EndpointError('invalid', 'File not found');
        return {
            type: stat.isDirectory ? 'directory' : 'file',
            size: stat.size,
            mtimeMs: stat.mtimeMs,
        };
    }
    projectList(pathText) {
        const fs = this.requireProjectFs();
        const path = this.normalizeMountPath(pathText);
        const stat = fs.stat(path);
        if (!stat)
            throw new _types_js__rspack_import_0.EndpointError('invalid', 'Directory not found');
        if (!stat.isDirectory)
            throw new _types_js__rspack_import_0.EndpointError('invalid', 'The path is not a directory');
        const children = fs.list(path);
        if (children.length > this.policy.limits.maxListEntries)
            throw new _types_js__rspack_import_0.EndpointError('limit', 'The directory listing exceeds the session limit');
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
    async handleStop(id) {
        if (this.stoppedFlag) {
            this.sendReply(id, _result_js__rspack_import_2.ok(null));
            return;
        }
        try {
            await this.performStop();
            this.sendReply(id, _result_js__rspack_import_2.ok(null));
        }
        catch (error) {
            this.sendReply(id, this.resultFromError(error));
        }
    }
    performStop() {
        if (this.stopTask)
            return this.stopTask;
        this.stopTask = (async () => {
            if (this.closedFlag)
                return;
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
                    }
                    else if (record.family === 'net-server' && this.adapter?.netCloseServer) {
                        await this.adapter.netCloseServer({ server: String(record.adapterId) }, this.callContext(signal));
                    }
                }
                catch {
                    // Closing a listener during shutdown is best effort.
                }
                this.closeHandle(handle, record);
            }
            if (this.adapter?.drainSession) {
                try {
                    await this.ensureAdapterSession();
                    await this.adapter.drainSession(this.sessionContext(), this.drainTimeout);
                }
                catch (error) {
                    const mapped = _result_js__rspack_import_2.errorOf(error);
                    this.recordError('session.drain', mapped.code, mapped.message);
                }
            }
            await this.finishClose();
            this.stoppedFlag = true;
            this.sendState();
        })();
        return this.stopTask;
    }
    async closeAdapterSessionOnce() {
        if (!this.adapter || this.adapterClosed)
            return;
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
                }
                catch {
                    // Best effort release for custom adapters without closeSession.
                }
            }
        }
        catch {
            // Shutdown must still finish.
        }
    }
    async finishClose() {
        for (const [, pending] of this.pending)
            pending.abort.abort();
        await this.closeAdapterSessionOnce();
        for (const [handle, record] of this.handles.clear()) {
            this.closedCount += 1;
            this.emit('endpoint-close', { family: record.family, handle });
        }
        this.stoppedFlag = true;
        this.sendState();
    }
    /** Force close the session (task end, abort or outer timeout). */
    close() {
        if (this.closeTask)
            return this.closeTask;
        this.closedFlag = true;
        this.closeTask = (async () => {
            await this.finishClose();
            return this.stats;
        })();
        return this.closeTask;
    }
}
//# sourceMappingURL=broker.js.map

},
"./dist/run/endpoints/handles.js"(__unused_rspack___webpack_module__, __webpack_exports__, __webpack_require__) {
__webpack_require__.r(__webpack_exports__);
__webpack_require__.d(__webpack_exports__, {
  EndpointHandleTable: () => (EndpointHandleTable)
});
/* import */ var _types_js__rspack_import_0 = /*#__PURE__*/ __webpack_require__("./dist/run/endpoints/types.js");
/** Session-scoped endpoint handle table. */

const FAMILY_PREFIX = {
    'http-server': 'hs',
    'http-request': 'hq',
    'http-response': 'hr',
    'net-server': 'ns',
    'net-connection': 'nc',
};
class EndpointHandleTable {
    nextId = 1;
    records = new Map();
    byAdapter = new Map();
    get size() {
        return this.records.size;
    }
    allocate(family, record) {
        const handle = `${FAMILY_PREFIX[family]}${this.nextId++}`;
        this.records.set(handle, { ...record, family });
        if (record.adapterId)
            this.byAdapter.set(`${family}:${record.adapterId}`, handle);
        return handle;
    }
    get(handle, expected) {
        const key = String(handle ?? '');
        const record = this.records.get(key);
        if (!record)
            throw new _types_js__rspack_import_0.EndpointError('invalid', 'The endpoint handle is not open in this session');
        if (expected && record.family !== expected)
            throw new _types_js__rspack_import_0.EndpointError('invalid', `The handle is a ${record.family}, not a ${expected}`);
        return record;
    }
    remove(handle) {
        const record = this.records.get(handle);
        if (!record)
            return null;
        this.records.delete(handle);
        if (record.adapterId) {
            const key = `${record.family}:${record.adapterId}`;
            if (this.byAdapter.get(key) === handle)
                this.byAdapter.delete(key);
        }
        return record;
    }
    findByAdapterId(family, adapterId) {
        return this.byAdapter.get(`${family}:${adapterId}`) ?? null;
    }
    entries() {
        return [...this.records.entries()];
    }
    clear() {
        const all = [...this.records.entries()];
        this.records.clear();
        this.byAdapter.clear();
        return all;
    }
}
//# sourceMappingURL=handles.js.map

},
"./dist/runtime/report.js"(__unused_rspack___webpack_module__, __webpack_exports__, __webpack_require__) {
__webpack_require__.r(__webpack_exports__);
__webpack_require__.d(__webpack_exports__, {
  runFailureResult: () => (runFailureResult),
  testFailureReport: () => (testFailureReport)
});
/** Structured failure results for errors raised before the VM starts. */
function testFailureReport(message) {
    const diagnostic = { file: null, message };
    return {
        dir: '/',
        version: '',
        startTime: new Date().toISOString(),
        durationMs: 0,
        files: [],
        tests: [],
        diagnostics: [diagnostic],
        counts: {
            files: 0,
            passedFiles: 0,
            failedFiles: 0,
            errorFiles: 0,
            tests: 0,
            passed: 0,
            failed: 0,
            errors: 0,
            pending: 0,
        },
        ok: false,
        exitCode: 2,
    };
}
function runFailureResult(message, name = 'RunError') {
    return {
        dir: '/',
        version: '',
        startTime: new Date().toISOString(),
        durationMs: 0,
        seed: 0,
        ticks: 0,
        files: [],
        prints: [],
        output: [],
        errors: [message],
        warnings: [],
        prompts: [],
        error: { name, message },
        ok: false,
        exitCode: 2,
    };
}
//# sourceMappingURL=report.js.map

},
"./dist/runtime/web/index.js"(__unused_rspack___webpack_module__, __webpack_exports__, __webpack_require__) {
__webpack_require__.r(__webpack_exports__);
__webpack_require__.d(__webpack_exports__, {
  execute: () => (execute),
  runProject: () => (runProject),
  testProject: () => (testProject)
});
/* import */ var _base64_js__rspack_import_5 = /*#__PURE__*/ __webpack_require__("./dist/base64.js");
/* import */ var _project_files_js__rspack_import_4 = /*#__PURE__*/ __webpack_require__("./dist/project-files.js");
/* import */ var _project_api_js__rspack_import_0 = /*#__PURE__*/ __webpack_require__("./dist/project-api.js");
/* import */ var _product_js__rspack_import_8 = /*#__PURE__*/ __webpack_require__("./dist/product.js");
/* import */ var _report_js__rspack_import_1 = /*#__PURE__*/ __webpack_require__("./dist/runtime/report.js");
/* import */ var _prompt_js__rspack_import_3 = /*#__PURE__*/ __webpack_require__("./dist/prompt.js");
/* import */ var _run_endpoints_broker_js__rspack_import_6 = /*#__PURE__*/ __webpack_require__("./dist/run/endpoints/broker.js");
/* import */ var _run_endpoints_grants_js__rspack_import_2 = /*#__PURE__*/ __webpack_require__("./dist/run/endpoints/grants.js");
/* import */ var _protocol_js__rspack_import_7 = /*#__PURE__*/ __webpack_require__("./dist/runtime/web/protocol.js");
/**
 * Browser runtime for `test()` and `run()`.
 *
 * Config and extensions are resolved on the calling thread. The project runs
 * in a worker. The worker loads the bundled browser VM lazily.
 *
 * Run endpoints are brokered on this page. The worker gets a dedicated
 * MessagePort endpoint client; a host adapter stays on the page.
 */









function serializableOptions(options) {
    const out = {};
    for (const key of [
        'filter',
        'testSelection',
        'entry',
        'files',
        'timeout',
        'seed',
        'ticksPerSecond',
        'failOnRuntimeError',
        'slow',
        'allowExternalIO',
        'security',
        'mode',
        'lifetime',
        'idleTimeout',
        'drainTimeout',
    ]) {
        const value = options[key];
        if (value !== undefined)
            out[key] = value;
    }
    return out;
}
function defaultWorkerUrl() {
    // Keep import.meta.url in a variable so the bundler leaves this runtime URL
    // alone instead of copying a source asset at build time.
    const base = import.meta.url;
    return new URL('./worker.js', base);
}
const claimedWorkers = new WeakSet();
const HANDSHAKE_TIMEOUT_MS = 5000;
function claimWorker(worker) {
    if (claimedWorkers.has(worker))
        throw new Error('The execution worker is already in use. createWorker must return a new Worker for each call because the runtime terminates it.');
    claimedWorkers.add(worker);
    return worker;
}
async function execute(mode, files, options = {}) {
    let prepared;
    try {
        prepared = await _project_api_js__rspack_import_0.prepareExecution(files, options);
    }
    catch (error) {
        const message = error?.message ?? String(error);
        options.onEvent?.({ event: 'diagnostic', file: null, message });
        const report = mode === 'run' ? _report_js__rspack_import_1.runFailureResult(message, error?.name ?? 'RunError') : _report_js__rspack_import_1.testFailureReport(message);
        options.onEvent?.({ event: 'run-end', result: report });
        return report;
    }
    const runMode = mode === 'run';
    const endpointRequested = runMode || options.endpointHost != null || options.endpointGrants != null || options.endpointLimits != null;
    let endpointPolicy = null;
    if (endpointRequested) {
        try {
            endpointPolicy = _run_endpoints_grants_js__rspack_import_2.normalizeEndpointPolicy({
                grants: options.endpointGrants,
                limits: options.endpointLimits,
            });
        }
        catch (error) {
            const message = error?.message ?? String(error);
            options.onEvent?.({ event: 'diagnostic', file: null, message });
            const report = mode === 'run' ? _report_js__rspack_import_1.runFailureResult(message, error?.name ?? 'RunError') : _report_js__rspack_import_1.testFailureReport(message);
            options.onEvent?.({ event: 'run-end', result: report });
            return report;
        }
    }
    const promptHandler = _prompt_js__rspack_import_3.normalizePromptInput(options.prompt);
    const serializedFiles = prepared.fs.listFiles('/').map((file) => ({
        path: _project_files_js__rspack_import_4.projectRelativePath(file),
        bytes: _base64_js__rspack_import_5.encodeBase64Bytes(prepared.fs.readBytes(file)),
    }));
    const worker = options.createWorker
        ? claimWorker(options.createWorker())
        : new Worker(options.workerUrl ?? defaultWorkerUrl(), { type: 'module' });
    const id = `fx-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const exactSelectionRequested = Array.isArray(options.testSelection) && options.testSelection.length > 0;
    const vmBundleRequested = options.vmBundleUrl != null;
    const handshakeRequested = exactSelectionRequested || vmBundleRequested;
    const sessionId = `fx-endpoint-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let broker = null;
    let port1 = null;
    let port2 = null;
    if (endpointPolicy) {
        const channel = new MessageChannel();
        port1 = channel.port1;
        port2 = channel.port2;
        broker = new _run_endpoints_broker_js__rspack_import_6.EndpointBroker({
            sessionId,
            policy: endpointPolicy,
            adapter: options.endpointHost ?? null,
            projectFs: prepared.fs,
            onEvent: options.onEvent,
            send: (message) => {
                try {
                    port1?.postMessage(message);
                }
                catch {
                    // The worker may already be gone.
                }
            },
            drainTimeout: options.drainTimeout ?? 5000,
        });
        port1.onmessage = (event) => broker?.handleMessage(event.data);
        port1.start?.();
    }
    let settled = false;
    let rejectCurrent = null;
    let hardTimeout = options.hardTimeout;
    if (hardTimeout == null) {
        if (runMode && options.mode === 'service') {
            const lifetime = Number(options.lifetime ?? 0);
            if (lifetime > 0) {
                const drain = Math.max(0, Number(options.drainTimeout ?? 5000));
                hardTimeout = lifetime + drain + 15000;
            }
        }
        else {
            hardTimeout = Math.max(Number(options.timeout ?? 0) > 0 ? Number(options.timeout) + 15000 : 30000, 30000);
        }
    }
    let timer = null;
    let handshakeTimer = null;
    if (hardTimeout != null) {
        timer = setTimeout(() => {
            fail(new Error(`Project ${mode} timed out after ${hardTimeout}ms`));
        }, hardTimeout);
    }
    const closeBroker = () => (broker ? broker.close() : Promise.resolve(null));
    const stopAll = () => {
        if (timer)
            clearTimeout(timer);
        timer = null;
        if (handshakeTimer)
            clearTimeout(handshakeTimer);
        handshakeTimer = null;
        options.signal?.removeEventListener('abort', abort);
        if (port1) {
            port1.onmessage = null;
            try {
                port1.close();
            }
            catch {
                // Already closed.
            }
        }
        try {
            port2?.close();
        }
        catch {
            // Already transferred or closed.
        }
        try {
            worker.terminate();
        }
        catch {
            // Already stopped.
        }
    };
    const abort = () => {
        const error = new Error('Project execution was cancelled');
        error.name = 'AbortError';
        fail(error);
    };
    function fail(error) {
        if (settled)
            return;
        settled = true;
        stopAll();
        closeBroker().then(() => rejectCurrent?.(error), () => rejectCurrent?.(error));
    }
    return new Promise((resolve, reject) => {
        rejectCurrent = reject;
        if (options.signal?.aborted) {
            abort();
            return;
        }
        options.signal?.addEventListener('abort', abort, { once: true });
        let executeSent = false;
        const submitExecute = () => {
            if (executeSent)
                return;
            executeSent = true;
            worker.postMessage({
                type: 'fx-execute',
                id,
                protocol: _protocol_js__rspack_import_7.WEB_WORKER_PROTOCOL,
                mode,
                files: serializedFiles,
                loaded: prepared.loaded,
                extensionState: prepared.extensionState,
                options: serializableOptions(options),
                ...(options.vmBundleUrl != null ? { vmBundleUrl: String(options.vmBundleUrl) } : {}),
                product: _product_js__rspack_import_8.loadProduct(),
                ...(endpointPolicy ? { endpoint: { sessionId, policy: endpointPolicy } } : {}),
                ...(port2 ? { port: port2 } : {}),
            }, port2 ? [port2] : []);
        };
        worker.addEventListener('message', (event) => {
            const message = event.data;
            if (!message || message.id !== id)
                return;
            if (message.type === 'fx-ready') {
                if (settled || executeSent)
                    return;
                if (handshakeTimer)
                    clearTimeout(handshakeTimer);
                handshakeTimer = null;
                if (message.protocol !== _protocol_js__rspack_import_7.WEB_WORKER_PROTOCOL) {
                    fail(new Error(`This execution worker uses protocol ${message.protocol ?? 'none'}; this runtime needs protocol ${_protocol_js__rspack_import_7.WEB_WORKER_PROTOCOL}`));
                    return;
                }
                if (exactSelectionRequested && message.features?.exactTestSelection !== true) {
                    fail(new Error('This execution worker does not support exact test selection; update the worker script'));
                    return;
                }
                if (vmBundleRequested && message.features?.vmBundleUrl !== true) {
                    fail(new Error('This execution worker does not support vmBundleUrl; update the worker script'));
                    return;
                }
                submitExecute();
                return;
            }
            if (message.type === 'fx-event') {
                options.onEvent?.(message.event);
            }
            else if (message.type === 'fx-result') {
                if (settled)
                    return;
                settled = true;
                stopAll();
                void closeBroker().then((summary) => {
                    const result = message.result;
                    if (result && summary)
                        result.endpoint = summary;
                    resolve(result);
                }, () => resolve(message.result));
            }
            else if (message.type === 'fx-error') {
                const error = new Error(message.error?.message ?? 'Execution failed');
                error.name = message.error?.name ?? 'Error';
                if (message.error?.exitCode != null)
                    error.exitCode = message.error.exitCode;
                fail(error);
            }
            else if (message.type === 'fx-prompt') {
                const sab = message.sab;
                const reply = (status, text) => {
                    if (!(sab instanceof SharedArrayBuffer))
                        return;
                    const bytes = new TextEncoder().encode(String(text)).slice(0, 8184);
                    const state = new Int32Array(sab, 0, 2);
                    new Uint8Array(sab, 8).set(bytes);
                    Atomics.store(state, 1, bytes.length);
                    Atomics.store(state, 0, status);
                    Atomics.notify(state, 0, 1);
                };
                if (!promptHandler) {
                    if (mode === 'test') {
                        reply(1, '');
                        return;
                    }
                    if (settled)
                        return;
                    settled = true;
                    stopAll();
                    void closeBroker().finally(() => reject(new Error('This project asks for input with run.prompt, but no prompt callback was provided')));
                    return;
                }
                void Promise.resolve(promptHandler(String(message.message ?? ''))).then((answer) => reply(1, String(answer ?? '')), (error) => {
                    if (sab instanceof SharedArrayBuffer) {
                        reply(2, error?.message ?? String(error));
                        return;
                    }
                    fail(error);
                });
            }
        });
        worker.addEventListener('error', (event) => {
            if (settled)
                return;
            settled = true;
            stopAll();
            const error = event instanceof Error ? event : new Error(String(event.message ?? event));
            void closeBroker().finally(() => reject(error));
        });
        if (handshakeRequested) {
            handshakeTimer = setTimeout(() => {
                handshakeTimer = null;
                fail(new Error('The execution worker did not answer the protocol handshake; the worker script is too old or does not support this runtime'));
            }, HANDSHAKE_TIMEOUT_MS);
            worker.postMessage({ type: 'fx-hello', id, protocol: _protocol_js__rspack_import_7.WEB_WORKER_PROTOCOL });
        }
        else {
            submitExecute();
        }
    });
}
function testProject(files, options = {}) {
    return execute('test', files, options);
}
function runProject(files, options = {}) {
    return execute('run', files, options);
}
//# sourceMappingURL=index.js.map

},
"./dist/runtime/web/protocol.js"(__unused_rspack___webpack_module__, __webpack_exports__, __webpack_require__) {
__webpack_require__.r(__webpack_exports__);
__webpack_require__.d(__webpack_exports__, {
  WEB_WORKER_FEATURES: () => (WEB_WORKER_FEATURES),
  WEB_WORKER_PROTOCOL: () => (WEB_WORKER_PROTOCOL)
});
/**
 * Page <-> worker message protocol for the browser runtime.
 *
 * Both sides import these values so the page can reject an older worker
 * before it runs a request that the worker cannot honor.
 */
const WEB_WORKER_PROTOCOL = 2;
const WEB_WORKER_FEATURES = {
    exactTestSelection: true,
    vmBundleUrl: true,
};
//# sourceMappingURL=protocol.js.map

},

};
