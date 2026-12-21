import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { test } from 'rstack/test';
import {
  DEFAULT_ENDPOINT_LIMITS,
  checkProject,
  compileProject,
  createNodeEndpointHost,
  listEndpointBlocks,
  normalizeEndpointPolicy,
  optionalFeatureSource,
  run,
} from '../dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tlsKey = await fs.readFile(path.join(root, 'test/fixtures/endpoints/tls/key.pem'), 'utf8');
const tlsCert = await fs.readFile(path.join(root, 'test/fixtures/endpoints/tls/cert.pem'), 'utf8');

const q = (value) => JSON.stringify(String(value));

function baseFiles() {
  return [
    {
      path: 'fx.yml',
      text: 'project:\n  name: Demo\nfx:\n  features:\n    json: true\n',
    },
    { path: 'extensions/fx-json.js', text: optionalFeatureSource('json') },
    { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
    { path: 'readme.txt', text: 'read me\n' },
  ];
}

function runFiles(runText) {
  return [...baseFiles(), { path: 'run/main.run.tfx', text: runText }];
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function waitForPort(runPromise, events, family = 'http-server') {
  let settled = null;
  runPromise.then(
    (result) => {
      settled = { result };
    },
    (error) => {
      settled = { error };
    },
  );
  const deadline = Date.now() + 10000;
  for (;;) {
    const open = events.find(
      (event) => event.event === 'endpoint-open' && event.family === family && typeof event.port === 'number',
    );
    if (open) return open.port;
    if (settled) {
      const detail = settled.error
        ? String(settled.error.message ?? settled.error)
        : `run ended with ${settled.result?.endReason}`;
      throw new Error(`No ${family} endpoint-open event (${detail})`);
    }
    if (Date.now() > deadline) throw new Error(`No ${family} endpoint-open event`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function canBind(port) {
  const probe = http.createServer();
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', resolve);
    });
    return true;
  } catch {
    return false;
  } finally {
    await closeServer(probe).catch(() => {});
  }
}

test('endpoint blocks are run-only and statement calls compile', async () => {
  const runText = `let server = "";
let fetched = "";
function main() {
  fs.mkdir("project", "nope", "{}");
  server = http.listen("127.0.0.1:0", "{}");
  fetched = http.fetch("GET", "http://127.0.0.1:1/", "{}", "", "utf8");
}
`;
  const files = runFiles(runText);
  const checked = await checkProject(files);
  assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics));

  const compiled = await compileProject(files);
  const text = JSON.stringify(compiled.project);
  assert.equal(text.includes('fxRun_discard'), false);
  assert.equal(text.includes('fxRun_http_listen'), false);

  const statementFiles = runFiles(`let srv = "";
let raw = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
  raw = http.respond("missing", 200, "{}", "body", "utf8");
  run.print(raw);
}
`);
  const statementCheck = await checkProject(statementFiles);
  assert.equal(statementCheck.ok, true, JSON.stringify(statementCheck.diagnostics));
  const result = await run(statementFiles, {
    endpointGrants: { httpListen: ['127.0.0.1:0'] },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.match(result.prints[0], /"code":"invalid"/);
});

test('run files require event handlers in sprite or stage source', async () => {
  const report = await checkProject(
    runFiles(`when broadcast("work") {
  run.print("work");
}
function main() {}
`),
  );
  assert.equal(report.ok, false);
  assert.ok(
    report.diagnostics.some((item) => /event handlers in sprite or stage source/.test(item.message)),
    JSON.stringify(report.diagnostics),
  );
});

test('endpoint policy normalization validates grants and limits', () => {
  const policy = normalizeEndpointPolicy({
    grants: {
      httpListen: ['127.0.0.1:0', '*:8080'],
      httpFetch: [
        'http://example.com/base',
        {
          origin: 'https://api.example.com',
          methods: ['get', 'post'],
          allowPrivate: true,
        },
      ],
      netConnect: ['tls://example.com:443', { host: '*.example.com', ports: [80] }],
      fs: { data: ['read', 'write'] },
      host: { mail: ['send'] },
    },
    limits: { maxFileBytes: 123, maxListEntries: 7 },
  });
  assert.equal(policy.grants.httpListen[0], '127.0.0.1:0');
  assert.equal(policy.grants.httpListen[1], '*:8080');
  assert.equal(policy.grants.httpFetch[0].pathPrefix, '/base');
  assert.deepEqual(policy.grants.httpFetch[1].methods, ['GET', 'POST']);
  assert.equal(policy.grants.netConnect[0].scheme, 'tls');
  assert.equal(policy.limits.maxFileBytes, 123);
  assert.equal(policy.limits.maxListEntries, 7);
  assert.equal(policy.limits.maxRequestBodyBytes, DEFAULT_ENDPOINT_LIMITS.maxRequestBodyBytes);

  assert.throws(() => normalizeEndpointPolicy({ grants: { unknown: [] } }), /unknown grant key/);
  assert.throws(() => normalizeEndpointPolicy({ grants: { httpListen: ['missing-port'] } }), /address/i);
  assert.throws(() => normalizeEndpointPolicy({ limits: { nope: 1 } }), /unknown limit/);
  assert.throws(() => normalizeEndpointPolicy({ limits: { maxFileBytes: 0 } }), /positive integer/);
  assert.throws(() => normalizeEndpointPolicy({ grants: { fs: { data: ['execute'] } } }), /"read" or "write"/);
});

test('listEndpointBlocks lists endpoint blocks in a run build', async () => {
  const compiled = await compileProject(
    runFiles(`let srv = "";
let a = "";
let b = "";
function main() {
  srv = http.listen("127.0.0.1:0", "{}");
  a = fs.read("project", "src/main.tfx", "utf8");
  b = host.call("page", "ping", "{}");
  run.print(a);
}
`),
    {
      runMode: true,
      sources: ['src/main.tfx', 'run/main.run.tfx'],
    },
  );
  assert.deepEqual(listEndpointBlocks(compiled.project), ['fs.read', 'host.call', 'http.listen']);
  assert.deepEqual(listEndpointBlocks(compiled), ['fs.read', 'host.call', 'http.listen']);
});

test('project mount is read-only and needs no grant', async () => {
  const runText = `let read = "";
let written = "";
let listed = "";
let stat = "";
let missing = "";
function main() {
  read = json.get("value", fs.read("project", "readme.txt", "utf8"));
  run.print(read);
  written = fs.write("project", "new.txt", "no", "utf8");
  run.print(written);
  listed = json.get("value", fs.list("project", "src"));
  run.print(listed);
  stat = json.get("value", fs.stat("project", "src/main.tfx"));
  run.print(stat);
  missing = fs.read("project", "nope.txt", "utf8");
  run.print(missing);
}
`;
  const result = await run(runFiles(runText));
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.prints[0], 'read me\n');
  assert.match(result.prints[1], /"code":"denied"/);
  assert.match(result.prints[2], /"path":"src\/main.tfx"/);
  assert.match(result.prints[3], /"type":"file"/);
  assert.match(result.prints[4], /"code":"invalid"/);
  assert.equal(result.endpoint.errors.length, 2);
});

test('HTTP server service accepts a real request, responds and stops', async () => {
  const headers = JSON.stringify({ 'content-type': 'text/plain' });
  const runText = `let srv = "";
let info = "";
let req = "";
let body = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
  info = json.get("value", http.info(srv));
  run.print(operators.join("port=", json.get("port", info)));
  req = json.get("value", http.accept(srv, 5000));
  info = json.get("value", http.requestInfo(req));
  run.print(operators.join("method=", json.get("method", info)));
  run.print(operators.join("url=", json.get("url", info)));
  body = json.get("value", http.body(req, "utf8"));
  run.print(operators.join("body=", body));
  http.respond(req, 201, ${q(headers)}, operators.join("echo:", body), "utf8");
  run.stop();
}
`;
  const events = [];
  const resultPromise = run(runFiles(runText), {
    mode: 'service',
    lifetime: 5000,
    endpointGrants: { httpListen: ['127.0.0.1:0'] },
    onEvent: (event) => events.push(event),
  });
  const port = await waitForPort(resultPromise, events);
  const response = await fetch(`http://127.0.0.1:${port}/hi?x=1`, {
    method: 'POST',
    body: 'abc',
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('content-type'), 'text/plain');
  assert.equal(await response.text(), 'echo:abc');

  const result = await resultPromise;
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.mode, 'service');
  assert.equal(result.endReason, 'stopped');
  assert.equal(result.prints[0], `port=${port}`);
  assert.deepEqual(result.prints.slice(1), ['method=POST', 'url=/hi?x=1', 'body=abc']);
  assert.equal(result.endpoint.opened, 2);
  assert.equal(result.endpoint.closed, 2);
  assert.equal(result.endpoint.open, 0);
  assert.equal(result.endpoint.bytesIn, 3);
  assert.equal(result.endpoint.bytesOut, 8);
  assert.deepEqual(result.endpoint.errors, []);
  assert.equal(await canBind(port), true);

  const open = events.find((event) => event.event === 'endpoint-open' && event.family === 'http-server');
  assert.equal(open.handle, 'hs1');
  assert.equal(open.address, '127.0.0.1');
  assert.equal(open.port, port);
  assert.ok(events.some((event) => event.event === 'endpoint-close' && event.family === 'http-request'));
  assert.ok(events.some((event) => event.event === 'endpoint-stop'));
  const eventText = JSON.stringify(events);
  assert.equal(eventText.includes('echo:abc'), false);
  assert.equal(eventText.includes('read me'), false);
});

test('service idle, lifetime, task close, drain and abort', async () => {
  const idleResult = await run(
    runFiles(`let srv = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
}
`),
    {
      mode: 'service',
      idleTimeout: 150,
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
    },
  );
  assert.equal(idleResult.ok, true, JSON.stringify(idleResult.error));
  assert.equal(idleResult.mode, 'service');
  assert.equal(idleResult.endReason, 'idle');
  assert.equal(idleResult.endpoint.opened, 1);
  assert.equal(idleResult.endpoint.closed, 1);
  assert.ok(idleResult.durationMs >= 100);
  assert.ok(idleResult.durationMs < 3000);

  const lifetimeEvents = [];
  const lifetimePromise = run(
    runFiles(`let srv = "";
let pending = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
  pending = http.accept(srv, 0);
}
`),
    {
      mode: 'service',
      lifetime: 150,
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
      onEvent: (event) => lifetimeEvents.push(event),
    },
  );
  const lifetimePort = await waitForPort(lifetimePromise, lifetimeEvents);
  const lifetimeResult = await lifetimePromise;
  assert.equal(lifetimeResult.ok, true, JSON.stringify(lifetimeResult.error));
  assert.equal(lifetimeResult.endReason, 'lifetime');
  assert.equal(lifetimeResult.endpoint.closed, 1);
  assert.equal(await canBind(lifetimePort), true);

  const taskEvents = [];
  const taskPromise = run(
    runFiles(`let srv = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
}
`),
    {
      timeout: 2000,
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
      onEvent: (event) => taskEvents.push(event),
    },
  );
  const taskPort = await waitForPort(taskPromise, taskEvents);
  const taskResult = await taskPromise;
  assert.equal(taskResult.mode, 'task');
  assert.equal(taskResult.endReason, 'completed');
  assert.equal(taskResult.endpoint.opened, 1);
  assert.equal(taskResult.endpoint.closed, 1);
  assert.equal(await canBind(taskPort), true);

  const drainEvents = [];
  const drainPromise = run(
    runFiles(`let srv = "";
let req = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
  req = json.get("value", http.accept(srv, 3000));
  run.stop();
  run.print("before-respond");
  http.respond(req, 200, "{}", "during-drain", "utf8");
  run.print("after-respond");
}
`),
    {
      mode: 'service',
      lifetime: 4000,
      drainTimeout: 500,
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
      onEvent: (event) => drainEvents.push(event),
    },
  );
  const drainPort = await waitForPort(drainPromise, drainEvents);
  const drainResponse = await fetch(`http://127.0.0.1:${drainPort}/`);
  assert.equal(drainResponse.status, 200);
  assert.equal(await drainResponse.text(), 'during-drain');
  const drainResult = await drainPromise;
  assert.equal(drainResult.endReason, 'stopped');
  assert.deepEqual(drainResult.prints, ['before-respond', 'after-respond']);
  assert.equal(drainResult.endpoint.bytesOut, 12);
  assert.equal(drainResult.endpoint.open, 0);

  const stuckEvents = [];
  const stuckPromise = run(
    runFiles(`let srv = "";
let req = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
  req = json.get("value", http.accept(srv, 3000));
  run.stop();
}
`),
    {
      mode: 'service',
      lifetime: 4000,
      drainTimeout: 150,
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
      onEvent: (event) => stuckEvents.push(event),
    },
  );
  const stuckPort = await waitForPort(stuckPromise, stuckEvents);
  const stuckClient = fetch(`http://127.0.0.1:${stuckPort}/`).then(
    async (response) => {
      try {
        await response.text();
        return 'response';
      } catch {
        return 'broken';
      }
    },
    () => 'rejected',
  );
  const stuckResult = await stuckPromise;
  assert.equal(stuckResult.endReason, 'stopped');
  assert.equal(stuckResult.endpoint.bytesOut, 0);
  assert.notEqual(await stuckClient, 'response');

  const abortEvents = [];
  const controller = new AbortController();
  const abortPromise = run(
    runFiles(`let srv = "";
let pending = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
  pending = http.accept(srv, 0);
}
`),
    {
      mode: 'service',
      signal: controller.signal,
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
      onEvent: (event) => abortEvents.push(event),
    },
  );
  const abortPort = await waitForPort(abortPromise, abortEvents);
  controller.abort();
  await assert.rejects(abortPromise, (error) => error.name === 'AbortError');
  assert.equal(await canBind(abortPort), true);
});

test('HTTP fetch grants, redirects, SSRF checks and response limits', async () => {
  const target = http.createServer((req, res) => {
    if (req.url === '/loop') {
      res.writeHead(302, { location: '/loop' });
      res.end();
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/ok' });
      res.end();
      return;
    }
    if (req.url === '/large') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('x'.repeat(100));
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/plain',
      'x-method': req.method,
    });
    res.end(`${req.method}:${req.url}`);
  });
  const port = await listen(target);
  const origin = `http://127.0.0.1:${port}`;
  const fetchRun = (method, url) => `let raw = "";
let res = "";
let info = "";
function main() {
  raw = http.fetch(${q(method)}, ${q(url)}, "{}", "", "utf8");
  run.print(raw);
  res = json.get("value", raw);
  info = json.get("value", http.responseInfo(res));
  run.print(operators.join("status=", json.get("status", info)));
  run.print(http.responseBody(res, "utf8"));
  http.release(res);
}
`;
  try {
    let result = await run(runFiles(fetchRun('GET', `${origin}/ok?q=1`)), {
      endpointGrants: { httpFetch: [`${origin}/ok`] },
    });
    assert.match(result.prints[0], /"ok":true/);
    assert.equal(result.prints[1], 'status=200');
    assert.equal(result.prints[2], '{"ok":true,"value":"GET:/ok?q=1"}');
    assert.equal(result.endpoint.opened, 1);
    assert.equal(result.endpoint.closed, 1);
    assert.equal(result.endpoint.bytesIn, 11);

    result = await run(runFiles(fetchRun('POST', `${origin}/ok`)), {
      endpointGrants: {
        httpFetch: [{ origin, methods: ['GET'], pathPrefix: '/ok' }],
      },
    });
    assert.match(result.prints[0], /"code":"denied"/);
    assert.equal(result.endpoint.errors[0].code, 'denied');

    result = await run(runFiles(fetchRun('GET', `${origin}/other`)), {
      endpointGrants: {
        httpFetch: [{ origin, methods: ['GET'], pathPrefix: '/ok' }],
      },
    });
    assert.match(result.prints[0], /"code":"denied"/);

    result = await run(runFiles(fetchRun('GET', `${origin}/redirect`)), {
      endpointGrants: { httpFetch: [`${origin}/redirect`] },
    });
    assert.match(result.prints[0], /"code":"denied"/);
    assert.match(result.prints[0], /GET is not granted/);

    result = await run(runFiles(fetchRun('GET', `${origin}/redirect`)), {
      endpointGrants: {
        httpFetch: [`${origin}/redirect`, `${origin}/ok`],
      },
    });
    assert.match(result.prints[0], /"ok":true/);
    assert.equal(result.prints[1], 'status=200');
    assert.equal(result.prints[2], '{"ok":true,"value":"GET:/ok"}');

    result = await run(runFiles(fetchRun('GET', `${origin}/loop`)), {
      endpointGrants: { httpFetch: [origin] },
    });
    assert.match(result.prints[0], /"code":"unavailable".*Too many redirects/);

    result = await run(runFiles(fetchRun('GET', `${origin}/large`)), {
      endpointGrants: { httpFetch: [origin] },
      endpointLimits: { maxResponseBodyBytes: 10 },
    });
    assert.match(result.prints[0], /"code":"limit"/);

    result = await run(runFiles(fetchRun('GET', 'http://169.254.169.254/latest/meta-data/')), {});
    assert.match(result.prints[0], /"code":"denied"/);

    const ssrfLookup = async () => [{ address: '127.0.0.1', family: 4 }];
    const ssrfHost = await createNodeEndpointHost({ lookup: ssrfLookup });
    const ssrfUrl = `http://internal.test:${port}/ok`;
    result = await run(runFiles(fetchRun('GET', ssrfUrl)), {
      endpointHost: ssrfHost,
      endpointGrants: { httpFetch: [ssrfUrl] },
    });
    assert.match(result.prints[0], /"code":"denied".*private/);

    result = await run(runFiles(fetchRun('GET', ssrfUrl)), {
      endpointHost: ssrfHost,
      endpointGrants: {
        httpFetch: [{ origin: `http://internal.test:${port}`, allowPrivate: true }],
      },
    });
    assert.match(result.prints[0], /"ok":true/);
    assert.equal(result.prints[1], 'status=200');
    assert.equal(result.prints[2], '{"ok":true,"value":"GET:/ok"}');
  } finally {
    await closeServer(target);
  }
});

test('HTTP server enforces body, queue and resource limits', async () => {
  const events = [];
  const bodyLimitPromise = run(
    runFiles(`let srv = "";
let pending = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
  pending = http.accept(srv, 0);
}
`),
    {
      mode: 'service',
      lifetime: 600,
      endpointLimits: { maxRequestBodyBytes: 5 },
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
      onEvent: (event) => events.push(event),
    },
  );
  const port = await waitForPort(bodyLimitPromise, events);
  const response = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    body: '1234567890',
  });
  assert.equal(response.status, 413);
  const result = await bodyLimitPromise;
  assert.equal(result.endReason, 'lifetime');
  assert.ok(result.endpoint.errors.some((error) => error.code === 'limit' && /body/i.test(error.message)));

  const resourceResult = await run(
    runFiles(`let a = "";
let b = "";
function main() {
  a = http.listen("127.0.0.1:0", "{}");
  run.print(a);
  b = http.listen("127.0.0.1:0", "{}");
  run.print(b);
}
`),
    {
      endpointLimits: { maxSessionResources: 1 },
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
    },
  );
  assert.match(resourceResult.prints[0], /"ok":true/);
  assert.match(resourceResult.prints[1], /"code":"limit"/);

  const queueEvents = [];
  const queuePromise = run(
    runFiles(`let srv = "";
function main() {
  srv = json.get("value", http.listen("127.0.0.1:0", "{}"));
}
`),
    {
      mode: 'service',
      lifetime: 500,
      endpointLimits: { maxQueuedRequests: 1 },
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
      onEvent: (event) => queueEvents.push(event),
    },
  );
  const queuePort = await waitForPort(queuePromise, queueEvents);
  const first = fetch(`http://127.0.0.1:${queuePort}/first`).catch(() => 'closed');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = await fetch(`http://127.0.0.1:${queuePort}/second`);
  assert.equal(second.status, 503);
  await queuePromise;
  await first;
});

test('TCP echo, timeouts, EOF and TLS verification', async () => {
  const runText = `let srv = "";
let info = "";
let conn = "";
let data = "";
let eof = "";
let closed = "";
function main() {
  srv = json.get("value", net.listen("127.0.0.1:0", "{}"));
  info = json.get("value", net.info(srv));
  conn = json.get("value", net.accept(srv, 3000));
  data = json.get("value", net.read(conn, 1024, 3000, "utf8"));
  run.print(operators.join("read=", data));
  net.write(conn, operators.join("echo:", data), "utf8");
  eof = net.read(conn, 1024, 3000, "utf8");
  run.print(eof);
  closed = net.close(conn);
  run.print(closed);
  net.closeServer(srv);
}
`;
  const events = [];
  const promise = run(runFiles(runText), {
    mode: 'service',
    lifetime: 5000,
    endpointGrants: { netListen: ['127.0.0.1:0'] },
    onEvent: (event) => events.push(event),
  });
  const port = await waitForPort(promise, events, 'net-server');
  const client = net.connect({ host: '127.0.0.1', port });
  let got = '';
  client.on('connect', () => client.write('ping'));
  client.on('data', (chunk) => {
    got += chunk.toString();
    client.end();
  });
  await new Promise((resolve) => client.on('close', resolve));
  const result = await promise;
  assert.equal(got, 'echo:ping');
  assert.equal(result.prints[0], 'read=ping');
  assert.match(result.prints[1], /"ok":true.*null/);
  assert.equal(result.prints[2], '{"ok":true,"value":null}');
  assert.deepEqual(result.endpoint.errors, []);
  assert.equal(result.endpoint.opened, 2);
  assert.equal(result.endpoint.bytesIn, 4);
  assert.equal(result.endpoint.bytesOut, 9);

  // Read timeout against a silent server.
  const silent = net.createServer(() => {});
  const silentPort = await listen(silent);
  try {
    const timeoutResult = await run(
      runFiles(`let conn = "";
let raw = "";
function main() {
  conn = json.get("value", net.connect("127.0.0.1:${silentPort}", "{}"));
  raw = net.read(conn, 1024, 100, "utf8");
  run.print(raw);
  net.close(conn);
}
`),
      { endpointGrants: { netConnect: [`tcp://127.0.0.1:${silentPort}`] } },
    );
    assert.match(timeoutResult.prints[0], /"code":"timeout"/);
  } finally {
    await closeServer(silent);
  }

  // TLS server with a credential name.
  const tlsEvents = [];
  const tlsHost = await createNodeEndpointHost({
    tls: { test: { key: tlsKey, cert: tlsCert } },
  });
  const tlsPromise = run(
    runFiles(`let srv = "";
let conn = "";
let data = "";
let eof = "";
function main() {
  srv = json.get("value", net.listen("127.0.0.1:0", ${q(JSON.stringify({ tls: 'test' }))}));
  conn = json.get("value", net.accept(srv, 3000));
  data = json.get("value", net.read(conn, 1024, 3000, "utf8"));
  net.write(conn, operators.join("tls:", data), "utf8");
  eof = json.get("value", net.read(conn, 1024, 3000, "utf8"));
  net.closeServer(srv);
}
`),
    {
      mode: 'service',
      lifetime: 5000,
      endpointHost: tlsHost,
      endpointGrants: { netListen: ['127.0.0.1:0'] },
      onEvent: (event) => tlsEvents.push(event),
    },
  );
  const tlsPort = await waitForPort(tlsPromise, tlsEvents, 'net-server');
  const tlsClient = await new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host: '127.0.0.1',
        port: tlsPort,
        ca: tlsCert,
        rejectUnauthorized: true,
      },
      () => resolve(socket),
    );
    socket.once('error', reject);
  });
  tlsClient.write('secure');
  let tlsGot = '';
  tlsClient.on('data', (chunk) => {
    tlsGot += chunk.toString();
    tlsClient.end();
  });
  await new Promise((resolve) => tlsClient.on('close', resolve));
  const tlsResult = await tlsPromise;
  assert.equal(tlsGot, 'tls:secure');
  assert.equal(tlsResult.endReason, 'completed');

  // TLS client with a trusted CA, and default verification failure.
  const tlsServer = tls.createServer({ key: tlsKey, cert: tlsCert }, (socket) => {
    socket.on('data', (chunk) => {
      socket.write(`reply:${chunk.toString()}`);
      socket.end();
    });
  });
  const serverPort = await new Promise((resolve, reject) => {
    tlsServer.once('error', reject);
    tlsServer.listen(0, '127.0.0.1', () => resolve(tlsServer.address().port));
  });
  try {
    const clientHost = await createNodeEndpointHost({
      tls: { test: { ca: tlsCert } },
    });
    const clientResult = await run(
      runFiles(`let conn = "";
function main() {
  conn = json.get("value", net.connect("127.0.0.1:${serverPort}", ${q(JSON.stringify({ tls: 'test' }))}));
  net.write(conn, "hi", "utf8");
  run.print(json.get("value", net.read(conn, 1024, 3000, "utf8")));
  net.close(conn);
}
`),
      {
        endpointHost: clientHost,
        endpointGrants: { netConnect: [`tls://127.0.0.1:${serverPort}`] },
      },
    );
    assert.equal(clientResult.prints[0], 'reply:hi');

    const untrusted = await run(
      runFiles(`let conn = "";
function main() {
  conn = net.connect("127.0.0.1:${serverPort}", ${q(JSON.stringify({ tls: true }))});
  run.print(conn);
}
`),
      {
        endpointGrants: { netConnect: [`tls://127.0.0.1:${serverPort}`] },
      },
    );
    assert.match(untrusted.prints[0], /"code":"unavailable"/);
  } finally {
    await closeServer(tlsServer);
  }
});

test('host filesystem mounts enforce grants, traversal and limits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fx-endpoint-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'fx-outside-'));
  try {
    await fs.writeFile(path.join(dir, 'a.txt'), 'hello');
    await fs.writeFile(path.join(dir, 'big.txt'), 'x'.repeat(100));
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'escape.txt'));
    await fs.mkdir(path.join(dir, 'many'));
    for (let i = 0; i < 6; i += 1) await fs.writeFile(path.join(dir, 'many', `f${i}.txt`), String(i));
    const host = await createNodeEndpointHost({
      mounts: { data: { path: dir } },
    });
    const runText = `let a = "";
let esc = "";
let trav = "";
let absolute = "";
let rooted = "";
let big = "";
let many = "";
function main() {
  run.print(fs.read("data", "a.txt", "utf8"));
  fs.write("data", "b.txt", "world", "utf8");
  fs.mkdir("data", "sub", ${q(JSON.stringify({ recursive: true }))});
  fs.rename("data", "b.txt", "sub/c.txt");
  run.print(fs.read("data", "sub/c.txt", "utf8"));
  run.print(fs.list("data", ""));
  run.print(fs.stat("data", "sub/c.txt"));
  fs.remove("data", "sub", ${q(JSON.stringify({ recursive: true }))});
  esc = fs.read("data", "escape.txt", "utf8");
  run.print(esc);
  trav = fs.read("data", "../outside", "utf8");
  run.print(trav);
  absolute = fs.read("data", "/etc/passwd", "utf8");
  run.print(absolute);
  rooted = fs.read("data", "/a.txt", "utf8");
  run.print(rooted);
  big = fs.read("data", "big.txt", "utf8");
  run.print(big);
  many = fs.list("data", "many");
  run.print(many);
}
`;
    const result = await run(runFiles(runText), {
      endpointHost: host,
      endpointGrants: { fs: { data: ['read', 'write'] } },
      endpointLimits: { maxFileBytes: 10, maxListEntries: 5 },
    });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.prints[0], '{"ok":true,"value":"hello"}');
    assert.equal(result.prints[1], '{"ok":true,"value":"world"}');
    assert.match(result.prints[2], /"path":"a.txt"/);
    assert.match(result.prints[2], /"path":"sub"/);
    assert.match(result.prints[3], /"type":"file"/);
    assert.match(result.prints[4], /"code":"denied".*symbolic link/);
    assert.match(result.prints[5], /"code":"invalid".*escapes the mount/);
    assert.match(result.prints[6], /"code":"invalid"/);
    assert.equal(result.prints[7], '{"ok":true,"value":"hello"}');
    assert.match(result.prints[8], /"code":"limit"/);
    assert.match(result.prints[9], /"code":"limit"/);

    const readOnly = await run(
      runFiles(`let raw = "";
function main() {
  raw = fs.write("data", "no.txt", "x", "utf8");
  run.print(raw);
}
`),
      {
        endpointHost: host,
        endpointGrants: { fs: { data: ['read'] } },
      },
    );
    assert.match(readOnly.prints[0], /"code":"denied".*not granted/);

    const noMount = await run(
      runFiles(`let raw = "";
function main() {
  raw = fs.read("data", "a.txt", "utf8");
  run.print(raw);
}
`),
      {},
    );
    assert.match(noMount.prints[0], /"code":"denied"/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('custom host endpoints handle grants, missing methods, limits and timeouts', async () => {
  const calls = [];
  const host = await createNodeEndpointHost({
    custom: {
      mail: {
        send: (args, context) => {
          calls.push({ args, sessionId: typeof context.sessionId });
          return { sent: args.to };
        },
        huge: () => ({ data: 'x'.repeat(100) }),
        slow: () => new Promise((resolve) => setTimeout(() => resolve('late'), 300)),
      },
    },
  });
  const runText = `let ok = "";
let denied = "";
let missing = "";
let tooBig = "";
let tooLarge = "";
let slow = "";
function main() {
  ok = host.call("mail", "send", ${q(JSON.stringify({ to: 'a@b.c' }))});
  run.print(ok);
  denied = host.call("mail", "delete", "{}");
  run.print(denied);
  missing = host.call("missing", "send", "{}");
  run.print(missing);
  tooBig = host.call("mail", "send", ${q(JSON.stringify({ note: 'x'.repeat(100) }))});
  run.print(tooBig);
  tooLarge = host.call("mail", "huge", "{}");
  run.print(tooLarge);
  slow = host.call("mail", "slow", "{}");
  run.print(slow);
}
`;
  const result = await run(runFiles(runText), {
    endpointHost: host,
    endpointGrants: {
      host: { mail: ['send', 'huge', 'slow'], missing: ['send'] },
    },
    endpointLimits: { maxHostPayloadBytes: 50, hostTimeoutMs: 100 },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.prints[0], '{"ok":true,"value":{"sent":"a@b.c"}}');
  assert.match(result.prints[1], /"code":"denied"/);
  assert.match(result.prints[2], /"code":"unsupported"/);
  assert.match(result.prints[3], /"code":"limit"/);
  assert.match(result.prints[4], /"code":"limit"/);
  assert.match(result.prints[5], /"code":"timeout"/);
  assert.equal(result.endpoint.errors.length, 4);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.to, 'a@b.c');
  assert.equal(calls[0].sessionId, 'string');

  const unsupported = await run(
    runFiles(`let raw = "";
function main() {
  raw = http.listen("127.0.0.1:0", "{}");
  run.print(raw);
}
`),
    {
      endpointHost: {},
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
    },
  );
  assert.match(unsupported.prints[0], /"code":"unsupported"/);
});
