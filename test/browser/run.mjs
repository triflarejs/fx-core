#!/usr/bin/env node
/**
 * Real Chromium tests for the browser runtime and pure core.
 *
 * Run `npm run test:browser`. This needs the Playwright Chromium browser:
 *   npx playwright install chromium
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startServer } from './server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function fixtureFiles(relative) {
  const base = path.join(root, relative);
  const files = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else files.push({ path: rel, text: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(base);
  return files;
}

const fxFiles = fixtureFiles('test/fixtures/fx').filter((file) => !file.path.startsWith('decompiled/'));

const server = await startServer(root, {
  '/test/vendor/': path.join(root, 'vendor'),
  '/test/browser/js/extension-worker/': path.join(root, 'vendor/browser/js/extension-worker'),
});
const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox'],
});

try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.goto(`${server.origin}/test/browser/harness.html`);
  await page.evaluate(async () => {
    await import('/test/browser/core.bundle.js');
  });

  // 1. Pure core on real Fx examples: check, compile, build, unpack, decompile.
  const pure = await page.evaluate(async (files) => {
    const core = globalThis.FXCore;
    const checked = await core.checkProject(files);
    const compiled = await core.compileProject(files);
    const first = await core.buildProject(files);
    const second = await core.buildProject(files);
    const archive = first.archive;
    const same =
      archive.length === second.archive.length && archive.every((value, index) => value === second.archive[index]);
    const unpacked = await core.unpackProject(archive);
    const decompiled = await core.decompileProjectFiles(archive);
    const allBlocks = compiled.project.targets.find((target) => target.name === 'AllBlocks');
    const bad = await core.checkProject([
      { path: 'fx.yml', text: 'name: Bad\n' },
      { path: 'src/main.tfx', text: 'sprite "Cat" {\n    let x = ;\n}\n' },
    ]);
    const player = files.find((file) => file.path === 'examples/player/player.tfx');
    return {
      check: {
        ok: checked.ok,
        codes: checked.diagnostics.map((item) => item.code),
      },
      extensions: compiled.project.extensions,
      targets: compiled.project.targets.map((target) => target.name),
      blockCount: Object.keys(allBlocks?.blocks ?? {}).length,
      archive: { length: archive.length, same },
      unpacked: {
        hasProject: unpacked.has('project.json'),
        files: unpacked.size,
      },
      decompiled: {
        player: /sprite "Player Character"/.test(decompiled),
        allBlocks: /AllBlocks/.test(decompiled),
      },
      formatted: /sprite "Player Character"/.test(player ? core.formatSource(player.text) : ''),
      bad: {
        ok: bad.ok,
        count: bad.diagnostics.length,
        code: bad.diagnostics[0]?.code,
      },
    };
  }, fxFiles);

  assert.equal(pure.check.ok, true);
  assert.ok(pure.check.codes.includes('FX703'));
  assert.deepEqual(pure.extensions, ['pen']);
  assert.ok(pure.targets.includes('AllBlocks'));
  assert.ok(pure.targets.includes('Player Character'));
  assert.ok(pure.targets.includes('Painter'));
  assert.ok(pure.blockCount > 500);
  assert.ok(pure.archive.length > 0);
  assert.equal(pure.archive.same, true);
  assert.equal(pure.unpacked.hasProject, true);
  assert.ok(pure.unpacked.files > 1);
  assert.equal(pure.decompiled.player, true);
  assert.equal(pure.decompiled.allBlocks, true);
  assert.equal(pure.formatted, true);
  assert.equal(pure.bad.ok, false);
  assert.ok(pure.bad.count > 0);
  assert.equal(pure.bad.code, 'FX000');

  // 2. Browser test() and run() with projects and extensions.
  const runtime = await page.evaluate(async () => {
    const core = globalThis.FXCore;
    const results = {};

    const simple = [
      { path: 'fx.yml', text: 'name: Demo\n' },
      {
        path: 'src/main.tfx',
        text: 'sprite "Cat" {\n    let score = 0;\n    when greenFlag { score = score + 1; }\n}\n',
      },
      {
        path: 'test/score.test.tfx',
        text: 'test "score" {\n    start();\n    step(2);\n    expect state.variable("score") == 1;\n}\n',
      },
    ];
    const simpleReport = await core.test(simple, {
      timeout: 5000,
      hardTimeout: 15000,
    });
    results.simple = {
      ok: simpleReport.ok,
      exitCode: simpleReport.exitCode,
      counts: simpleReport.counts,
    };

    const extension = `
class Probe {
  getInfo() {
    return {
      id: "probe",
      name: "Probe",
      blocks: [{ opcode: "hello", blockType: "reporter", text: "h" }],
    };
  }
  hello() {
    return "hi:" + String(Scratch.extensions.unsandboxed) + ":" + typeof process;
  }
}
Scratch.extensions.register(new Probe());
`;
    const sandboxed = [
      {
        path: 'fx.yml',
        text: 'project:\n  extensions:\n    - extensions/probe.js\n',
      },
      { path: 'extensions/probe.js', text: extension },
      {
        path: 'src/main.tfx',
        text: 'sprite "Cat" {\n    let msg = "";\n    when greenFlag { msg = probe.hello(); }\n}\n',
      },
      {
        path: 'test/probe.test.tfx',
        text: 'test "probe" {\n    start();\n    step(2);\n    repeat (50) { step(1); }\n    expect state.variable("msg") == "hi:undefined:undefined";\n}\n',
      },
    ];
    const sandboxedReport = await core.test(sandboxed, {
      timeout: 5000,
      hardTimeout: 15000,
      slow: true,
    });
    results.sandboxed = {
      ok: sandboxedReport.ok,
      counts: sandboxedReport.counts,
    };

    const trustedExtension = `
if (!Scratch.extensions.unsandboxed) throw new Error("need unsandboxed");
class Trusted {
  getInfo() {
    return {
      id: "trusted",
      name: "Trusted",
      blocks: [{ opcode: "hello", blockType: "reporter", text: "h" }],
    };
  }
  hello() {
    return "trusted:" + Scratch.vm.runtime.targets.length;
  }
}
Scratch.extensions.register(new Trusted());
`;
    const trusted = [
      {
        path: 'fx.yml',
        text: 'project:\n  extensions:\n    - extensions/trusted.js\n  unsandboxed:\n    - trusted\nfx:\n  security:\n    extensions: unsandboxed\n',
      },
      { path: 'extensions/trusted.js', text: trustedExtension },
      {
        path: 'src/main.tfx',
        text: 'sprite "Cat" {\n    let msg = "";\n    when greenFlag { msg = trusted.hello(); }\n}\n',
      },
      {
        path: 'test/trusted.test.tfx',
        text: 'test "trusted" {\n    start();\n    step(2);\n    expect state.variable("msg") == "trusted:2";\n}\n',
      },
    ];
    const trustedReport = await core.test(trusted, {
      timeout: 5000,
      hardTimeout: 15000,
      trustedExtensions: ['trusted'],
    });
    results.trusted = {
      ok: trustedReport.ok,
      counts: trustedReport.counts,
    };

    const pen = [
      { path: 'fx.yml', text: 'name: Pen\n' },
      {
        path: 'src/main.tfx',
        text: 'sprite "Cat" {\n    let cleared = 0;\n    when greenFlag { pen.clear(); cleared = 1; }\n}\n',
      },
      {
        path: 'test/pen.test.tfx',
        text: 'test "pen" {\n    start();\n    step(2);\n    expect state.variable("cleared") == 1;\n}\n',
      },
    ];
    const penReport = await core.test(pen, {
      timeout: 5000,
      hardTimeout: 15000,
    });
    results.pen = { ok: penReport.ok, counts: penReport.counts };

    const failing = [
      { path: 'fx.yml', text: 'name: Fail\n' },
      {
        path: 'src/main.tfx',
        text: 'sprite "Cat" {\n    let score = 0;\n    when greenFlag { score = 1; }\n}\n',
      },
      {
        path: 'test/fail.test.tfx',
        text: 'test "fails" {\n    start();\n    step(2);\n    expect state.variable("score") == 2;\n}\n',
      },
    ];
    const failingReport = await core.test(failing, {
      timeout: 5000,
      hardTimeout: 15000,
    });
    results.failing = {
      ok: failingReport.ok,
      exitCode: failingReport.exitCode,
      counts: failingReport.counts,
      error: failingReport.files[0]?.tests[0]?.error ?? null,
    };

    const runFiles = [
      { path: 'fx.yml', text: 'name: Run\n' },
      { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
      {
        path: 'run/main.run.tfx',
        text: 'let answer = "";\nfunction main() {\n    run.print("hello");\n    answer = run.prompt("name?");\n    run.print(operators.join("hi ", answer));\n}\n',
      },
    ];
    const runResult = await core.run(runFiles, {
      timeout: 5000,
      hardTimeout: 15000,
      prompt: async (message) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return message === 'name?' ? 'world' : '';
      },
    });
    results.run = {
      ok: runResult.ok,
      exitCode: runResult.exitCode,
      prints: runResult.prints,
      prompts: runResult.prompts,
      error: runResult.error,
    };

    return results;
  });

  assert.equal(runtime.simple.ok, true);
  assert.equal(runtime.simple.counts.passed, 1);
  assert.equal(runtime.sandboxed.ok, true);
  assert.equal(runtime.sandboxed.counts.passed, 1);
  assert.equal(runtime.trusted.ok, true);
  assert.equal(runtime.trusted.counts.passed, 1);
  assert.equal(runtime.pen.ok, true);
  assert.equal(runtime.pen.counts.passed, 1);
  assert.equal(runtime.failing.ok, false);
  assert.equal(runtime.failing.exitCode, 1);
  assert.equal(runtime.failing.counts.failed, 1);
  assert.ok(runtime.failing.error);
  assert.equal(runtime.run.ok, true);
  assert.equal(runtime.run.exitCode, 0);
  assert.deepEqual(runtime.run.prints, ['hello', 'hi world']);
  assert.deepEqual(runtime.run.prompts, [{ message: 'name?', answer: 'world' }]);

  // 2a. Web runtime host hooks: worker factory, worker URL and VM bundle URL.
  const hooks = await page.evaluate(async () => {
    const core = globalThis.FXCore;
    const simple = [
      { path: 'fx.yml', text: 'name: Demo\n' },
      {
        path: 'src/main.tfx',
        text: 'sprite "Cat" {\n    let score = 0;\n    when greenFlag { score = score + 1; }\n}\n',
      },
      {
        path: 'test/score.test.tfx',
        text: 'test "score" {\n    start();\n    step(2);\n    expect state.variable("score") == 1;\n}\n',
      },
    ];
    let created = 0;
    const custom = await core.test(simple, {
      timeout: 5000,
      hardTimeout: 15000,
      createWorker: () => {
        created += 1;
        return new Worker('/test/browser/worker.js', { type: 'module' });
      },
      vmBundleUrl: '/test/vendor/browser/scratch-vm.js',
      testSelection: [{ file: 'test/score.test.tfx', name: 'score' }],
    });

    let workerUrlError = null;
    try {
      await core.test(simple, {
        timeout: 1000,
        hardTimeout: 3000,
        workerUrl: '/test/browser/missing-worker.js',
      });
    } catch (error) {
      workerUrlError = error?.message ?? String(error);
    }

    let vmBundleUrlError = null;
    try {
      await core.test(simple, {
        timeout: 1000,
        hardTimeout: 5000,
        vmBundleUrl: '/test/vendor/missing-vm.js',
      });
    } catch (error) {
      vmBundleUrlError = error?.message ?? String(error);
    }

    return {
      custom: { ok: custom.ok, created, counts: custom.counts },
      workerUrlError,
      vmBundleUrlError,
    };
  });
  assert.equal(hooks.custom.ok, true);
  assert.equal(hooks.custom.created, 1);
  assert.equal(hooks.custom.counts.tests, 1);
  assert.ok(hooks.workerUrlError != null);
  assert.match(hooks.vmBundleUrlError ?? '', /missing-vm\.js/);

  // 2b. Run endpoints: project mount, custom page adapter and service mode.
  const endpoints = await page.evaluate(async () => {
    const core = globalThis.FXCore;
    const base = [
      { path: 'fx.yml', text: 'name: Endpoints\n' },
      { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
    ];
    const defaultFiles = [
      ...base,
      {
        path: 'run/main.run.tfx',
        text: `let read = "";
let write = "";
let listen = "";
function main() {
  read = fs.read("project", "src/main.tfx", "utf8");
  run.print(read);
  write = fs.write("project", "no.txt", "x", "utf8");
  run.print(write);
  listen = http.listen("127.0.0.1:0", "{}");
  run.print(listen);
}
`,
      },
    ];
    const defaultResult = await core.run(defaultFiles, {
      endpointGrants: { httpListen: ['127.0.0.1:0'] },
    });

    const calls = [];
    const customAdapter = {
      async hostCall(args) {
        calls.push(args);
        return { pong: args.args.x };
      },
    };
    const customFiles = [
      ...base,
      {
        path: 'run/main.run.tfx',
        text: `let result = "";
function main() {
  result = host.call("page", "ping", "{\\"x\\":1}");
  run.print(result);
}
`,
      },
    ];
    const customResult = await core.run(customFiles, {
      endpointHost: customAdapter,
      endpointGrants: { host: { page: ['ping'] } },
    });

    let release = () => {};
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const serviceAdapter = {
      async hostCall() {
        await gate;
        return 'done';
      },
    };
    const serviceFiles = [
      ...base,
      {
        path: 'run/main.run.tfx',
        text: `let result = "";
function main() {
  result = host.call("page", "wait", "{}");
  run.print(result);
}
`,
      },
    ];
    const servicePromise = core.run(serviceFiles, {
      mode: 'service',
      endpointHost: serviceAdapter,
      endpointGrants: { host: { page: ['wait'] } },
    });
    setTimeout(release, 60);
    const serviceResult = await servicePromise;

    const cancelAdapter = {
      hostCall: () => new Promise(() => {}),
    };
    const controller = new AbortController();
    const cancelPromise = core.run(serviceFiles, {
      mode: 'service',
      endpointHost: cancelAdapter,
      endpointGrants: { host: { page: ['wait'] } },
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    let cancelError = null;
    try {
      await cancelPromise;
    } catch (error) {
      cancelError = error?.name ?? String(error);
    }

    return {
      project: {
        ok: defaultResult.ok,
        prints: defaultResult.prints,
        error: defaultResult.error,
      },
      custom: {
        ok: customResult.ok,
        prints: customResult.prints,
        error: customResult.error,
        calls: calls.length,
      },
      service: {
        ok: serviceResult.ok,
        mode: serviceResult.mode,
        endReason: serviceResult.endReason,
        prints: serviceResult.prints,
        error: serviceResult.error,
      },
      cancel: cancelError,
    };
  });

  assert.equal(endpoints.project.ok, true, JSON.stringify(endpoints.project.error));
  assert.equal(endpoints.project.prints.length, 3);
  assert.match(endpoints.project.prints[0], /sprite/);
  assert.match(endpoints.project.prints[1], /"code":"denied"/);
  assert.match(endpoints.project.prints[2], /"code":"unsupported"/);
  assert.equal(endpoints.custom.ok, true, JSON.stringify(endpoints.custom.error));
  assert.deepEqual(endpoints.custom.prints, ['{"ok":true,"value":{"pong":1}}']);
  assert.equal(endpoints.custom.calls, 1);
  assert.equal(endpoints.service.ok, true, JSON.stringify(endpoints.service.error));
  assert.equal(endpoints.service.mode, 'service');
  assert.equal(endpoints.service.endReason, 'completed');
  assert.deepEqual(endpoints.service.prints, ['{"ok":true,"value":"done"}']);
  assert.equal(endpoints.cancel, 'AbortError');

  assert.deepEqual(pageErrors, []);
  console.log('browser tests passed: pure core and runtime');
} finally {
  await browser.close();
  await server.close();
}
