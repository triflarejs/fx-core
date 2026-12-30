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
