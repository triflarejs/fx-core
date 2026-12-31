<div align="center">

<p><img src="https://github.com/triflarejs/fx-core/raw/refs/heads/alpha/assets/icon.svg" alt="Triflare Fx Core" width="96" height="96"></p>

# Triflare Fx Core

![](https://img.shields.io/github/v/release/triflarejs/fx-core)
![](https://img.shields.io/github/issues/triflarejs/fx-core)
![](https://img.shields.io/github/issues-pr/triflarejs/fx-core)
![](https://github.com/triflarejs/fx-core/actions/workflows/ci.yml/badge.svg)

_The core engine for Triflare Fx. Parse, compile, inspect extensions, pack, decompile, test and run projects in Node and the browser._

</div>

## Why

Triflare Fx projects need a compiler, analyzer, and headless runtime that behave the same in a terminal, a CI job, and a browser editor. Triflare Fx Core provides that engine as pure functions over virtual project files. Hosts such as the CLI, editor tools, and dev servers supply the files and the user interface.

## Features

- **Language tooling:** Tokenize, parse, format, and lint Fx source, with source maps for compiled blocks.
- **Deterministic builds:** Compile a project to PenguinMod project JSON, asset bytes, and an `.sb3` archive. Stable IDs are on by default, so the same input gives the same output.
- **Project checks:** Check config, source, extensions, tests, and run files. `checkProject` returns diagnostics instead of throwing for project errors.
- **Incremental sessions:** `createProjectSession` caches compile, build, and check results, and skips unchanged inputs.
- **Liquid Compile cache:** Per-file and per-target caches skip untouched sprites and only recheck targets whose dependencies changed. Use the in-memory cache for dev sessions, or `.fx-cache/` in Node builds.
- **Extensions:** Inspect built-in, local, remote, and data-URI extensions. Audit extension capabilities and keep lock entries for extension sources.
- **Archives and inspection:** Pack, unpack, decompile, diff, merge, and verify builds with a manifest.
- **Headless tests and runs:** Run `.test.tfx` tests and `.run.tfx` entries in an isolated Node child process or a browser worker. Runs support deterministic seeds and ticks, timeouts, cancellation, prompt callbacks, and explicit endpoint grants.
- **Safe defaults:** Network access and host filesystem access are off. Extensions run sandboxed unless the host allows them. The core never reads the host filesystem or prints output.

## Install

```sh
npm install @triflare/fx-core
```

## Usage

Pass project files as a virtual file set. In Node, read the files yourself and give each one a project-relative `path` and `text` or `bytes`.

```ts
import { buildProject, checkProject } from '@triflare/fx-core';
import { writeFile } from 'node:fs/promises';

const files = [
  {
    path: 'fx.yml',
    text: `project:
  name: Demo
  fps: 60
`,
  },
  {
    path: 'src/main.tfx',
    text: `sprite "Cat" {
    let score = 0;
    when greenFlag {
        score = score + 1;
    }
}
`,
  },
];

const report = await checkProject(files);
if (!report.ok) {
  console.error(report.diagnostics);
  process.exit(1);
}

const { archive } = await buildProject(files);
await writeFile('build/demo.sb3', archive);
```

For repeat Node builds, keep a disk cache under the project's `.fx-cache/` directory:

```ts
import { buildProject } from '@triflarejs/fx-core';
import { createFileCompileCache } from '@triflarejs/fx-core/runtime/node';

const cache = createFileCompileCache('/path/to/project');
await buildProject(files, { cache });
```

Pass `noCache: true` to ignore and skip cache writes for one build. Pass `timings` to collect per-stage durations.

### Defaults, match and defer

`left ?? right` returns `left` unless it is missing (`null`, `undefined`, or `""`). It keeps `0`, `false` and `"0"`. `left` is evaluated once and `right` is evaluated eagerly. `??` binds tighter than `or` and looser than `and` (comparisons bind tighter than `??`).

```tfx
label = title ?? "Untitled";
```

`match` compares a value once against grouped constant labels and runs only the first matching case. Labels can be numbers, strings, or booleans. There is no fallthrough, and `else` is optional.

```tfx
match state {
    case "ok", 200 { run.print("ok"); }
    case "missing" { run.print("missing"); }
    else { run.print("other"); }
}
```

`defer { ... }` registers cleanup directly inside a script or function body. Cleanups run in reverse source order (LIFO) when the body ends normally or returns. A return value is evaluated before the cleanup runs. Nested `defer` declarations are errors, and cleanup bodies cannot contain `return`, another `defer`, or actions that stop the script (`control.stop`, `control.deleteThisClone`).

**Forced-stop limit:** cleanup does **not** run when a script is stopped from outside, including `control.stop()`, the stop button, a green flag restart, clone deletion, or a runtime error. Scratch removes the thread in those cases, so its cleanup blocks never execute.

### Test and run

Tests live in `test/**/*.test.tfx`. Runs live in `run/**/*.run.tfx`.

```ts
import { test } from '@triflare/fx-core';

const report = await test([
  ...files,
  {
    path: 'test/score.test.tfx',
    text: `test "score" {
    start();
    step(2);
    expect state.variable("score") == 1;
}
`,
  },
]);

if (!report.ok) {
  console.error(report.counts, report.files);
  process.exitCode = report.exitCode;
}
```

Use `run()` to execute a project's run entry. Both functions use the Node child-process runtime in Node and the Web Worker runtime in the browser.

### Test fakes, generated inputs and replay

Test files can declare fakes to replace project custom blocks or catalog blocks in tests and in project scripts called by those tests:

```tfx
fake Cat.greet(name) returns "Hi " + name;
fake Cat.cleanup();

test "greeting uses the fake" {
    expect Cat.greet("Ada") == "Hi Ada";
    Cat.cleanup();
    start();
    step(2);
    expect state.callCount("Cat.cleanup") >= 1;
    expect state.calls("Cat.greet")[0][0] == "Ada";
}
```

Fakes are allowed in test bodies, shared test functions, and at the top level of test files. A fake with no `returns` gives `0` (or is a no-op for commands). A fake return expression is synchronous and supports literals, identifiers, arrays, member/index access, unary/binary operators (including `??`), arithmetic, comparisons, `and`, and `or`; calls are rejected there. Parameters must match the call's positional arity, blocks with a body or `else` cannot be faked, and duplicate or unknown fakes are test errors. Test helpers, `state.*`, and `generate.*` cannot be faked. Faked project procedures and catalog blocks are intercepted both from test code and from project scripts; a compiled procedure is replaced so real returning procedures in the same script still work.

`state.calls(name)` returns a copy of the recorded positional argument arrays for that fake; `state.callCount(name)` returns the number of calls. Use the declared name (for example `"Cat.greet"`) or the canonical sprite/Stage name. `reset()` keeps fake declarations and clears their call logs.

Declare a per-test seed with `test "name" with seed 42 { ... }`. Without a seed, the test uses the run seed. Each test outcome reports its effective `seed`; the run result reports `generatorVersion` (`mulberry32-v1`).

Generators use a separate deterministic PRNG stream derived from the effective test seed:

- `generate.integer(min, max)` — inclusive integer range.
- `generate.number(min, max)` — finite float range.
- `generate.string(minLength, maxLength, alphabet?)` — inclusive lengths, default lowercase alphanumeric alphabet, maximum length 1024.
- `generate.boolean()` — true or false.
- `generate.pick(values)` — one item from a non-empty array.

Project `Math.random` also uses the effective test seed but a separate stream. On failure, the test outcome includes `generated` (the last 20 generated values) and `generatedCount` (the total number generated). Replay a failure by running the same test with the same effective seed; test order and selection do not change that test's input stream. The core returns the seed, so a host CLI can print a replay hint; this repository has no CLI.

## Compatibility

| Runtime  | Supported                   |
| -------- | --------------------------- |
| Node.js  | v26.13+                     |
| Browser  | Supported in bundled builds |
| Deno     | Not supported               |
| Bun      | Not supported               |
| CommonJS | Not supported               |

## Part of Triflare

Triflare Fx Core is part of [Triflare](https://github.com/triflarejs), building TypeScript tools for developers. See the [other products](https://github.com/triflarejs).

## Contributing

1. Fork and clone the repo
2. Install dependencies and run the checks:

   ```sh
   npm install
   npm run check   # lint, format and types
   npm test        # unit tests
   ```

3. Open a pull request against `alpha`
