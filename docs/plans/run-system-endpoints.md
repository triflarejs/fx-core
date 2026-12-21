# Fx Core run endpoints scale-up

Status: draft for review. No implementation yet.

Scope: `@triflare/fx-core` only. The Fx 2 CLI and its runner are not part
of this plan.

## 1. Goal

Today a run can write terminal output, report warnings and errors, assert a
condition, and ask for one line of input. Those blocks are `run.print`,
`run.warn`, `run.error`, `run.assert` and `run.prompt`. A project cannot open a
socket, listen for a request, or touch a host file.

This plan adds **run endpoints**. A run endpoint is one named host operation
that project code can call during a run. The trusted host does the real work.
Project code stays in the headless VM.

The first release should let a project:

- listen for HTTP requests and send HTTP responses;
- make HTTP requests to other machines;
- open raw TCP connections with optional TLS;
- listen for and accept raw TCP connections with optional TLS;
- read and write files under host mounts that the caller supplies;
- read its own project files in a read-only mount;
- call custom endpoints that the host defines.

Every capability is off by default. The host operator grants capabilities
through trusted configuration before the run starts. The core never asks a
person for permission during a run, so the same setup works in a terminal, in
Docker and in CI. The core enforces grants, limits, lifetimes and cleanup. The
host adapter performs the system calls.

## 2. Current state and gaps

`run.*` blocks compile to `fxRun_*` opcodes. Only a run build emits them.
Normal builds drop or fold them. The run runner implements them directly on the
VM runtime.

In Node, `run()` starts a child process with no inherited environment
variables and Node permission flags. The child holds the VM. In the browser,
`run()` starts a worker that holds the VM.

This model has four limits for system access:

1. There is no stable boundary for named operations, permissions, handles or
   structured results.
2. A run ends when its scripts finish. A timeout is a wall-clock limit for the
   whole run. There is no service lifetime or graceful stop.
3. The runner does not wake on host events or wait without spinning while a
   script waits for a network event.
4. Node permission flags apply to the whole child process. They cannot limit
   one project to one address, one origin or one host directory.

The new design must fix all four limits without weakening the current default.

## 3. Terms and design rules

- **Run session:** one call to `run()`. Each session has its own handles,
  grants, resources and result. Nothing survives after the call returns.
- **Endpoint:** one named operation group, such as HTTP server, HTTP client,
  raw network or filesystem.
- **Endpoint host:** trusted code supplied by the caller or platform runtime
  that performs endpoint I/O.
- **Broker:** the trusted side that owns sockets, files and other host
  resources for a session. Project code talks to it only through the endpoint
  channel.
- **Grant:** permission for one capability and scope, for one session. Grants
  come from host policy that the operator sets before the run starts.
- **Handle:** opaque string that names one session resource, such as a server,
  request, connection or response. Handles are valid only in their session.

These rules shape the design:

1. **The core stays host-agnostic.** The core owns the block API, grant checks,
   result format, limits, handles, lifecycle and events. Host adapters own the
   operating-system work. The pure core path gains no Node imports.
2. **The project does not get direct system objects.** A Node child or browser
   worker never receives a socket, a stream or a host file descriptor. All
   endpoint work goes through the broker. Existing direct access for trusted
   unsandboxed extensions stays separate and is not widened by this plan.
3. **Access is denied by default, without prompts.** A project file cannot
   grant itself access. Only the trusted host grants capabilities, from
   operator policy, before the session starts. The core has no approval
   prompt and no flow that waits for a person. Existing `fx.security` settings
   still control today's VM fetch and extension rules. They do not grant
   endpoints.
4. **The API uses plain values and handles.** Fx block values are strings and
   numbers. Structured data uses JSON text. Binary data uses base64 with an
   explicit encoding. There are no callbacks, function values or code strings
   across the boundary.
5. **Task runs keep their behavior. Service runs are explicit.** A caller must
   ask for service mode before a run can stay alive for listeners.
6. **Support depends on the host.** A host can lack an endpoint. The core then
   returns an `unsupported` error and does not pretend the operation worked.
7. **Real time and VM time are separate.** VM waits and timers use simulated
   ticks. Endpoint timeouts, idle timeouts and lifetimes use real time.

## 4. Endpoint contract

Each endpoint call is a request from the VM to the host over a private channel.
The channel is Node IPC for Node runs and a `MessagePort` for browser runs.
Each message has a session token, a call id and one operation name. The channel
supports concurrent calls, replies, cancellation and timeouts.

### Block values

- Handles are opaque strings. A handle from one session is rejected in every
  other session. A handle of one family is rejected by another family.
- Headers, metadata and options use JSON object text.
- Byte functions take an encoding argument: `"utf8"` or `"base64"`. They
  return text or base64 text as requested.
- Operations that can fail return JSON result text:

  ```json
  { "ok": true, "value": "srv_3" }
  ```

  ```json
  { "ok": false, "error": { "code": "denied", "message": "..." } }
  ```

- Accessors on a valid handle return simple scalar values. A bad or closed
  handle returns a result error and does not take down the VM.

Result codes are `denied`, `unsupported`, `invalid`, `timeout`, `closed`,
`limit` and `unavailable`. A denied or invalid call emits an event. The project
can inspect the error and decide what to do. It does not stop the session by
itself.

### Called blocks

All new blocks are run-only. A normal build drops or folds them, as it does
for the current `run.*` blocks. This keeps host handles and host access out of
published projects. These blocks belong to the existing run feature. There is
no separate endpoint feature switch.

The first version proposes these block groups. The final names and argument
order need review before implementation.

| Group        | Proposed blocks                                                                                                                                                                                                                                              | Purpose                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Session      | `run.stop()`                                                                                                                                                                                                                                                 | Start a graceful service stop.                                 |
| HTTP server  | `http.listen(address, optionsJson)`, `http.accept(server, timeoutMs)`, `http.requestInfo(request)`, `http.body(request, encoding)`, `http.respond(request, status, headersJson, body, encoding)`, `http.close(server)`                                       | Bind, wait for requests, read a request and send one response. |
| HTTP client  | `http.fetch(method, url, headersJson, body, encoding)`, `http.responseInfo(response)`, `http.responseBody(response, encoding)`, `http.release(response)`                                                                                                     | Make one request and read its response.                        |
| Raw network  | `net.listen(address, optionsJson)`, `net.accept(server, timeoutMs)`, `net.connect(address, optionsJson)`, `net.read(connection, maxBytes, timeoutMs, encoding)`, `net.write(connection, data, encoding)`, `net.close(connection)`, `net.closeServer(server)` | Stream bytes over TCP or TLS.                                  |
| Files        | `fs.read(mount, path, encoding)`, `fs.write(mount, path, data, encoding)`, `fs.list(mount, path)`, `fs.stat(mount, path)`, `fs.mkdir(mount, path, optionsJson)`, `fs.remove(mount, path, optionsJson)`, `fs.rename(mount, from, to)`                         | Work with files in a named mount.                              |
| Host-defined | `host.call(name, method, argsJson)`                                                                                                                                                                                                                          | Call an operation that the host registered.                    |

More details:

- `address` is a host and port string, such as `"127.0.0.1:8080"`. Port `0`
  asks the host for a free port, and the listener info reports the real port.
- `optionsJson` can ask for TLS by a host-side credential name. Private keys
  never enter project code or project files.
- The first HTTP version buffers request and response bodies up to a host
  limit. If a request body is too large, the server replies with `413` and the
  project does not receive that request. Raw sockets provide chunked reads and
  writes for protocols that need streaming. Streaming HTTP bodies, server-sent
  events and WebSocket servers are later work.
- The built-in read-only mount is named `project`. It reads the same virtual
  file set that the caller passed to `run()`. It is available without a host
  mount grant. Host adapters may add other mounts with read and write grants.
- Custom endpoints are generic in the first version. The host adapter defines
  their names, methods and argument checks. Typed catalogs for custom endpoints
  are later work.

### Events

The core emits endpoint lifecycle events through `onEvent`:

- `endpoint-open` and `endpoint-close` for listeners, connections and files;
- `endpoint-denied` and `endpoint-error` with the operation and a short reason;
- `endpoint-stop` when a service starts draining.

Events contain counts, addresses and result codes. They do not contain request
bodies, file contents or secrets by default. The core never prints events. A
host can log or audit them.

## 5. Grants and security

### Where grants come from

Grants are operator policy. The person or system that starts the host process
sets the policy once, before any project code runs. The core and the host
never ask a person for consent during a run.

A host can read policy from these trusted sources, in this order:

1. **Host options.** The code that calls `run()` passes a policy object, as in
   the example below. The policy is fixed for that session.
2. **Operator policy file or deployment config.** The launcher points the host
   at a trusted config file or environment setting. In Docker this can be a
   mounted policy file or a compose setting. The project cannot read or change
   it.
3. **Named profiles.** A host can offer pre-approved sets of grants, such as
   `dev-loopback` or `data-read-only`. The operator picks a profile name from
   trusted config; the host expands it to exact grants.

A project may declare the endpoints it uses so that build output and review
tools can show them. That list is a request, not a permission. The operator
policy, not the project, decides what is granted.

A host may also add an optional approval screen in its own user interface for
local development. It lives in the host, never in the core, and it is not the
only way to grant access. If a host has no UI or no terminal, policy still
works the same way.

An operator may choose a broad policy when the process already runs in a
restricted environment, such as one container per project. The core does not
detect containers and does not widen grants by itself. The operator makes that
choice in policy.

An ungranted call fails at once with `denied`. It never waits for approval.

### Grant shape

A proposed `run()` call looks like this. The adapter and mounts stay on the
trusted side. Only the grant data goes to the child or worker.

```ts
const endpointHost = createNodeEndpointHost({
  mounts: {
    data: { path: '/srv/data' },
  },
});

const result = await run(files, {
  mode: 'service',
  endpointHost,
  endpointGrants: {
    httpListen: ['127.0.0.1:8080'],
    httpFetch: ['https://api.example.com'],
    netConnect: ['tcp://127.0.0.1:9000'],
    fs: { data: ['read'] },
    host: { mail: ['send'] },
  },
  lifetime: 60 * 60 * 1000,
  idleTimeout: 60 * 1000,
  drainTimeout: 5000,
});
```

A grant names a capability and its exact scope:

- **Listen:** exact IP and port. A wildcard bind such as `0.0.0.0:8080` needs
  an explicit wildcard grant. Port `0` needs an explicit `:0` grant.
- **HTTP client:** exact origin (scheme, host and port), with optional method
  and path-prefix limits. Redirects run only to origins that are also granted.
  An HTTPS request does not downgrade to HTTP by default.
- **Raw network connect:** exact target or host pattern with allowed ports. The
  host resolves the name, checks the address, and connects to the checked
  address. This prevents a name from changing to a blocked address between the
  check and the connect.
- **Filesystem:** mount name and access mode, `read` or `write`. A write grant
  must be explicit. A read grant does not imply write.
- **Custom endpoint:** endpoint name and method. The host adapter owns the
  meaning of the method and must enforce its own limits.

Loopback, private, link-local and cloud-metadata addresses need an explicit
grant or are denied by default. A host can relax that rule for a named
development grant. A host can always narrow a grant further.

### What a project cannot do

- A `fx.yml` file cannot grant an endpoint. It is project input, not operator
  policy.
- `fx.security.network: true` or `fx.security.filesystem: true` does not grant
  HTTP listeners, raw sockets or host files. Those settings keep their current
  meaning for VM fetch and extensions.
- A session cannot use another session's handles.
- Project code cannot pass a host path outside a mount, follow a symlink out of
  a mount, or choose a TLS key directly.

The core can list which endpoint blocks a build contains. Lint and review tools
can show that list before a host starts a run. Granting stays a host action.

### Defaults and limits

The host adapter sets limits. The core applies common limits before work starts
and checks every result size. Proposed defaults are:

- HTTP headers and bodies have fixed maximum sizes;
- each listener has a connection limit and a bounded waiting-request queue;
- each socket has a read size, a write size and a total byte budget;
- each file operation has a size limit, and each directory listing has an entry
  limit;
- each custom endpoint call has a JSON payload limit and a timeout;
- each session has a total open-resource limit.

A limit failure returns `limit`. An HTTP adapter may also send `413`, `429` or
`503` before project code sees the request. Every limit is configurable by the
caller. All limits have conservative defaults.

## 6. Lifecycle and concurrency

`run()` gets a `mode` option and service timers:

- **Task mode (default).** This is today's behavior. The run ends when its
  scripts finish or when `timeout` expires. Any open endpoint resources close
  at the end. A pending endpoint call receives `closed`.
- **Service mode.** This is for servers and other long-lived work. The run can
  stay alive after `main` returns while it has an open listener, connection or
  request, or while a script is running. A service has no default wall-clock
  timeout. The host sets `lifetime` if it needs one and can always cancel with
  `AbortSignal`.

`timeout` remains the task-mode deadline. It does not set the service lifetime.
The runtime also has an outer hard guard. Today that guard uses the task
`timeout + 15000` or 30 seconds. In service mode the guard uses `lifetime` and
`drainTimeout` when the host sets a lifetime. Without a lifetime, only a stop,
cancel, idle timeout or error ends the service. Tests and hosts can still pass
an explicit hard guard.

A service ends in one of these ways:

1. Project code calls `run.stop()`. The service stops accepting new work, waits
   for in-flight work for up to `drainTimeout`, closes the remaining resources
   and returns.
2. The caller aborts the signal. The session is cancelled at once. All
   resources close, and the child or worker is killed.
3. `lifetime` expires. The service drains like `run.stop()`, then forces a
   close if needed.
4. `idleTimeout` expires with no active request or connection and no runnable
   script. Waiting `accept` calls do not count as activity. The service closes
   and returns with a normal stop status.
5. A fatal script error fails the run, as it does today. Shutdown still closes
   every resource and kills the child or worker.

`run.stop()` is a graceful stop. `AbortSignal` is an immediate cancel. The
result includes why the session ended, open and closed resource counts, bytes
moved and endpoint errors. A clean stop is not a failed run.

Concurrency rules:

- Several `accept` calls may wait on one server. The first waiter gets the next
  request. With no waiter, requests queue up to the limit and then receive
  `503`.
- A wait in one VM script does not stop other scripts. The VM thread suspends
  until the endpoint call resolves. Several existing scripts can wait on a
  server at the same time, so a project can serve more than one request at a
  time.
- The first version adds no new thread-creation block. If run-file workers prove
  necessary, add a small `run.spawn(name, arg)` later instead of callbacks.
- When only endpoint waits remain, the runner sleeps until the next channel
  message, timer or signal. It does not spin and does not advance VM ticks. VM
  time advances only while VM work runs.
- Bind alone does not answer requests. A server needs an `http.accept` loop in
  a script. If no script accepts, requests stay queued until `idleTimeout`,
  `lifetime` or stop.

Each run is one session. There is no daemon or listener that survives a run.
A host that needs permanent service keeps its `run()` promise alive or starts
a new run later.

## 7. Host bridge and platforms

The host side is a small request router. It receives a call with a session
token, call id, operation and arguments. It checks the grant, passes allowed
work to the endpoint adapter, and returns the result. Cancel, timeout and
session stop messages close the matching work. The adapter never receives a
project callback, and the VM never receives a host object.

### Node

The broker lives in the caller process, next to the code that already reads the
host and resolves extensions. The Node adapter uses `node:http`, `node:https`,
`node:net`, `node:tls` and `node:fs`. It owns mounts, TLS credentials and
limits.

The VM stays in the child process with the current permission settings. A
grant for an endpoint does not add `--allow-net` or `--allow-fs-read=*` to the
child. Endpoint calls travel over IPC. The child therefore has no direct
socket or host file to misuse. Existing network and filesystem flags remain
for today's VM fetch and trusted extensions; they are not the endpoint
permission model.

The parent process is trusted code. A bug in the adapter can affect the host,
so adapters live in the core runtime, stay small, and validate every input.
An optional separate broker process can come later behind the same channel
if isolation needs grow.

### Browser

The worker talks to a bridge on the host page through a dedicated
`MessagePort`. The page owns any installed adapter. A browser page cannot bind
a TCP port or use raw TCP, and a browser worker cannot either. The default web
adapter therefore supports only the read-only virtual `project` mount. HTTP
clients and other endpoints work only when the host page supplies an adapter
that can perform them, for example a request to a backend service. Browser
fetch rules, including CORS, still apply.

A browser can still use `host.call` through a page adapter. Local TCP or HTTP
servers need a Node host. The API gives a clear `unsupported` result when no
suitable adapter exists.

| Endpoint                 | Node host with default adapter | Browser host with no adapter | Browser host with custom adapter              |
| ------------------------ | ------------------------------ | ---------------------------- | --------------------------------------------- |
| Project files, read-only | Yes                            | Yes                          | Yes                                           |
| HTTP server              | Yes                            | No                           | Only if the adapter supplies it               |
| HTTP client              | Yes                            | No                           | Yes, subject to the adapter and browser rules |
| Raw TCP/TLS              | Yes                            | No                           | Only if the adapter supplies it               |
| Host filesystem mounts   | Yes, caller mounts             | No                           | Only if the adapter supplies it               |
| Custom endpoints         | Yes, if registered             | No                           | Yes, if registered                            |

Custom endpoints use the same channel and grants as built-in families. The
core enforces session scope, method grants and payload limits. The host adapter
defines the endpoint contract and enforces its own rules.

## 8. Code shape

| Area                                    | Change                                                                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/run/endpoints/`                    | New core-only code for endpoint types, result helpers, grant matching, handle tables, protocol messages, limits and static block requirements. |
| `src/run/runner.ts`                     | Service mode, endpoint wake-up, stop and drain, endpoint primitives, events and result fields.                                                 |
| `src/catalog.ts`                        | Add the run-only endpoint blocks.                                                                                                              |
| `src/runtime/options.ts`, `src/api.ts`  | Add `mode`, endpoint grants, adapter option and service timers. Keep pure types free of host code.                                             |
| `src/runtime/node/index.ts`, `child.ts` | Parent-side channel and adapter wiring; child-side IPC calls and no direct endpoint access.                                                    |
| `src/runtime/node/endpoints.ts`         | New Node adapter for HTTP, network, files and mounts.                                                                                          |
| `src/runtime/web/index.ts`, `worker.ts` | Worker-to-page endpoint channel and browser host bridge.                                                                                       |
| `src/compiler.ts`                       | No new syntax is needed. Run-only endpoint blocks compile like current `run.*` blocks. Static requirement collection is optional follow-up.    |
| `test/` and `test/browser/`             | Unit, loopback integration, security, lifecycle and browser bridge tests.                                                                      |

The core endpoint code must not import `node:*`. `npm run check:pure` must keep
passing. The browser bundle must keep working without the Node adapter.

## 9. Work phases

### Phase 0: Contract baseline

- Record the current task-run behavior and results as tests.
- Fix the names, result shape, grant shape and mode semantics from this plan.
- Write a short threat model for listeners, outbound requests, file mounts and
  custom endpoints.
- Confirm the Node child permission flags and the browser worker boundary.

Gate: review approves the contract; existing tests pass unchanged.

### Phase 1: Session channel and service lifecycle

- Add the core endpoint channel, call ids, session tokens, handle table,
  result format and grant matching.
- Add Node parent-child and page-worker bridges with a small test adapter.
- Add `mode: "task" | "service"`, `run.stop()`, `lifetime`, `idleTimeout`,
  `drainTimeout`, wake-up waits and cleanup.
- Add events and result fields for resources and errors.
- Add read-only project-file access.

Gate: a test adapter works through the real Node and browser worker channels.
A service stays idle without spinning, wakes on an event, drains and stops.
Task runs behave as before. Cancel and timeout leave no child, worker or
resource open.

### Phase 2: HTTP in the Node adapter

- Add the Node HTTP server and client adapter.
- Implement listen, accept, request accessors, respond, close, fetch, response
  accessors and release.
- Add request limits, connection limits, queue limits, redirect checks and
  SSRF checks.
- Add loopback-only defaults and explicit wildcard grants.

Gate: a real HTTP client sends a request to a service run and receives its
response. A missing grant is denied. An oversized body gets `413`. Stop closes
the port, and the test can bind that port again.

### Phase 3: Raw TCP and TLS

- Add `net.listen`, `net.accept`, `net.connect`, chunked read and write,
  backpressure, close and timeouts.
- Support TLS with host credential names. Verify peer certificates by default.
- Apply target grants, resolved-address checks and byte limits.

Gate: loopback TCP echo and TLS tests pass. Denied targets fail. Slow readers
cause backpressure without unbounded memory. Stop closes every connection.

### Phase 4: Host filesystem mounts

- Add read, write, list, stat, mkdir, remove and rename within named mounts.
- Add path normalization, mount-root checks, traversal denial and symlink
  escape denial in the adapter.
- Enforce read and write grants, file-size limits and atomic-write rules.
- Keep the virtual `project` mount read-only.

Gate: tests with temporary host directories pass. A path that escapes a mount
or follows a symlink outside it is denied. The default run has no host mount.

### Phase 5: Custom endpoints and browser host bridge

- Add `host.call` and host-registered endpoint methods.
- Add the browser page adapter bridge, with payload transfer, cancellation and
  unsupported results.
- Export the public types and adapter contract from the core entry point.
- Document the platform matrix and custom endpoint rules.

Gate: a browser test installs a test adapter on the page and calls it from a
worker run, including cancel and error cases. Browser runs without an adapter
return `unsupported` for native network and host filesystem operations.

### Phase 6: Hardening and release

- Test protocol limits, malformed messages, concurrent calls, many connections
  and shutdown races.
- Run leak checks for child processes, workers, listeners, sockets and files.
- Audit Node child flags and verify that endpoint grants do not widen them.
- Run conformance cases against the Node adapter and a test adapter that uses
  the same project code.
- Document limits, security rules, service mode and adapter authoring. Record
  measured load and cleanup results.

Gate: all checks pass. Default task runs still have no system access. Optional
families such as UDP, HTTP streaming or WebSocket servers start only from
measured needs.

## 10. Tests and acceptance

Existing tests stay as the baseline. New tests cover these points:

- No endpoint works without a grant. A project config cannot grant itself.
- Every grant scope is checked: exact listen address, origin, redirect, target,
  mount, access mode and custom method.
- Node children cannot open endpoint sockets or mount files directly. The
  broker does the work.
- Real loopback tests cover HTTP server, HTTP client, TCP and TLS.
- Path traversal, symlink escape and path aliases are denied within mounts.
- SSRF checks cover private, loopback, link-local and metadata addresses, plus
  a name that resolves to a blocked address after the check.
- Limits cover request and response bodies, headers, connections, queues, file
  sizes, listings, custom payloads and total session resources.
- Lifecycle tests cover task completion, `run.stop()`, `AbortSignal`,
  `lifetime`, `idleTimeout`, `drainTimeout`, the outer hard guard, error exit
  and forced cleanup.
- After each lifecycle test, the port can be rebound and no child, worker,
  socket, timer or file handle remains.
- Browser tests use a real browser worker and page bridge. Local sockets are
  reported as unsupported without an adapter.
- The pure core import check still passes. The browser bundle builds and runs
  without Node adapters.

Acceptance for the first complete version:

1. A service run can listen on a granted loopback address, answer real HTTP
   requests, and stop cleanly. Default task runs still end and close as they do
   today.
2. A project can make granted HTTP and TCP/TLS connections and stream bytes
   with limits. No ungranted target is reachable.
3. Host mounts enforce read and write grants and block path escape. The
   project mount is read-only. No host mount exists by default.
4. Every call runs through the broker. Endpoint grants do not add filesystem
   or network permission flags to the Node child.
5. A browser can use endpoints only through a host adapter it provides. A host
   without an adapter gets `unsupported` for native network and filesystem
   work.
6. Stop, cancel, timeout, idle exit and errors close every resource and kill
   the child or worker when needed.
7. No Fx 2 CLI code changes are part of this work.

## 11. Out of scope

- The Fx 2 `fx run` command and runner. This plan adds no CLI flags.
- Native TCP listeners or raw sockets in a browser.
- UDP, WebSocket servers, server-sent events and streaming HTTP bodies in the
  first version. Raw TCP carries custom streaming protocols in the meantime.
- Starting child processes, loading native modules, reading environment
  variables or exposing secrets as built-in endpoints. A trusted host can add
  a custom endpoint later under explicit grants.
- Raw devices, windows, audio, cameras and a visible renderer. Runs stay
  headless.
- A daemon, supervisor or resource that survives one `run()` call.
- Automatic grants from project config or from existing `fx.security` flags.

## 12. Decisions for review

These are the recommended decisions. No implementation starts until they are
accepted or changed.

1. Support HTTP server, HTTP client, raw TCP/TLS, host filesystem mounts and
   custom host endpoints. Defer UDP, WebSockets, streaming HTTP bodies and
   process launch.
2. Require explicit service mode. A service has no default lifetime; the host
   sets one if it needs a limit. `run.stop()` is graceful and
   `AbortSignal` is immediate cancel.
3. Use non-interactive operator policy for grants. The core never prompts or
   waits for approval. Hosts set grants from trusted config before the run,
   including in Docker and CI. Keep existing `fx.security.network` and
   `fx.security.filesystem` separate from endpoint access.
4. Keep the broker in the caller process on Node for the first version. Keep
   the child sandbox unchanged and pass only serialized grants over the
   channel.
5. Use handles and blocking endpoint calls, not callbacks or function values.
   Add worker threads only if real projects need them.
6. Make support host-dependent. Node supplies built-in adapters. The browser
   supplies only project files and host-installed adapters.
7. Keep project feature gating separate from the run engine. Today Fx Core
   does not reject a project when `fx.features.run` is off, while Fx 2 does.
   Recommendation: `run()` stays an engine call that a host may gate, and the
   difference is documented. Enforcing the project flag in the core would be a
   separate contract change because current API tests run without that flag.
