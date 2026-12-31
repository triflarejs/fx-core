import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'rstack/test';
import JSZip from 'jszip';
import {
  CATALOG,
  DEFAULT_SECURITY,
  FeatureError,
  buildProject,
  checkProject,
  clearInspectionCache,
  compileProject,
  createMemoryFs,
  decompileProject,
  decompileProjectFiles,
  defaultOptionalFeatureFile,
  disableOptionalFeature,
  enableOptionalFeature,
  formatSource,
  getOptionalFeature,
  inspectExtension,
  isBuiltinExtension,
  lintSource,
  mergePrograms,
  migrateOptionalFeatureConfig,
  optionalFeatureEnabled,
  optionalFeatureForExtension,
  optionalFeatureNames,
  optionalFeatureSource,
  loadProduct,
  packProject,
  parse,
  parseConfigText,
  readExtensionDataUri,
  resolveOptionalFeatureFile,
  rewriteExtensionUrl,
  run,
  setProduct,
  sha256,
  test as runTests,
  tokenize,
  unpackProject as unpack,
  updateOptionalFeature,
} from '../dist/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fixtureFiles(relative) {
  const base = path.join(root, relative);
  const files = [];
  const walk = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else files.push({ path: rel, bytes: new Uint8Array(fs.readFileSync(full)) });
    }
  };
  walk(base);
  return files;
}

const simpleProject = [
  { path: 'fx.yml', text: 'name: Demo\n' },
  {
    path: 'src/main.tfx',
    text: 'sprite "Cat" {\n    let score = 0;\n    when greenFlag {\n        score = score + 1;\n    }\n}\n',
  },
];

const exampleExtension = `
class Example {
  getInfo() {
    return {
      id: "example",
      name: "Example",
      blocks: [{ opcode: "hello", blockType: "reporter", text: "hello" }],
    };
  }
  hello() {
    return "hi";
  }
}
Scratch.extensions.register(new Example());
`;

test('catalog export and product metadata override are public', async () => {
  assert.ok(Object.keys(CATALOG).length > 0);
  assert.equal(typeof CATALOG['motion.moveSteps'], 'object');
  const original = loadProduct();
  try {
    setProduct({ ...original, name: 'Triflare Fx', version: '3.0.0' });
    assert.equal(loadProduct().name, 'Triflare Fx');
    assert.equal(loadProduct().version, '3.0.0');
    assert.equal(parseConfigText('project:\n  width: 480\n').project.name, 'Triflare Fx Project');
    const built = await buildProject(simpleProject);
    assert.equal(built.manifest.generator.name, 'Triflare Fx');
    assert.equal(built.manifest.generator.version, '3.0.0');
  } finally {
    setProduct(null);
  }
  assert.equal(loadProduct().name, original.name);
});

test('pure language and lint functions work without a VM', () => {
  assert.ok(tokenize('let x = 1;').length > 0);
  const ast = parse('sprite "Cat" {}\n');
  assert.equal(ast.sprites.length, 1);
  assert.match(formatSource('sprite "Cat" {}\n'), /sprite "Cat"/);
  assert.deepEqual(lintSource('let x = 1;', { file: 'src/main.tfx' }), []);
  assert.deepEqual(parseConfigText('project:\n  name: Demo\n').project.name, 'Demo');
  assert.deepEqual(DEFAULT_SECURITY, {
    network: false,
    filesystem: false,
    extensions: 'sandboxed',
  });
  const merged = mergePrograms([
    { ast: parse('sprite "A" {}\n'), file: '/a.tfx' },
    { ast: parse('sprite "B" {}\n'), file: '/b.tfx' },
  ]);
  assert.equal(merged.sprites.length, 2);
});

test('compile is deterministic by default and random with stableIds false', async () => {
  const first = await compileProject(simpleProject);
  const second = await compileProject(simpleProject);
  assert.equal(JSON.stringify(first.project), JSON.stringify(second.project));
  const random = await compileProject(simpleProject, { stableIds: false });
  assert.notEqual(JSON.stringify(first.project), JSON.stringify(random.project));
  const checked = await checkProject(simpleProject);
  assert.equal(checked.ok, true);
});

test('archives are deterministic and round-trip through unpack and decompile', async () => {
  const one = await buildProject(simpleProject);
  const two = await buildProject(simpleProject);
  assert.ok(one.archive instanceof Uint8Array);
  assert.equal(Buffer.compare(Buffer.from(one.archive), Buffer.from(two.archive)), 0);
  const files = await unpack(one.archive);
  assert.ok(files instanceof Map);
  assert.ok(files.has('project.json'));
  const json = JSON.parse(new TextDecoder().decode(files.get('project.json')));
  const source = decompileProject(json);
  assert.match(source, /sprite "Cat"/);
  assert.match(await decompileProjectFiles(one.archive), /sprite "Cat"/);
  const repacked = await packProject(json, files);
  assert.ok(repacked instanceof Uint8Array);
});

test('decompiler turns variable and list names into valid identifiers', async () => {
  const project = {
    targets: [
      {
        isStage: true,
        name: 'Stage',
        variables: {
          v1: ['my variable', 0],
          v2: ['word #', 7],
          v3: ['myvariable', 1],
          v4: ['true', 2],
        },
        lists: { l1: ['my list', ['a', 'b']] },
        blocks: {
          hat: { opcode: 'event_whenflagclicked', topLevel: true, next: 'set' },
          set: {
            opcode: 'data_setvariableto',
            fields: { VARIABLE: ['my variable', 'v1'] },
            inputs: { VALUE: [1, [10, 'hi']] },
            parent: 'hat',
            next: 'add',
          },
          add: {
            opcode: 'data_addtolist',
            fields: { LIST: ['my list', 'l1'] },
            inputs: { ITEM: [1, [10, 'x']] },
            parent: 'set',
            next: 'change',
          },
          change: {
            opcode: 'data_changevariableby',
            fields: { VARIABLE: ['word #', 'v2'] },
            inputs: { VALUE: [1, [4, '1']] },
            parent: 'add',
            next: 'say',
          },
          say: {
            opcode: 'looks_say',
            inputs: { MESSAGE: [3, 'report', [12, 'my variable', 'v1']] },
            parent: 'change',
          },
          report: {
            opcode: 'data_variable',
            fields: { VARIABLE: ['my variable', 'v1'] },
          },
        },
        costumes: [],
        sounds: [],
      },
    ],
    extensions: [],
    meta: {},
  };
  const source = decompileProject(project);
  assert.match(source, /let myvariable = 0;/);
  assert.match(source, /let word_ = 7;/);
  assert.match(source, /let myvariable_2 = 1;/);
  assert.match(source, /let _true = 2;/);
  assert.match(source, /list mylist = \["a", "b"\];/);
  assert.match(source, /myvariable = "hi";/);
  assert.match(source, /mylist\.push\("x"\);/);
  assert.match(source, /word_ \+= 1;/);
  assert.match(source, /looks\.say\(myvariable\);/);
  const compiled = await compileProject([{ path: 'src/main.tfx', text: source }]);
  assert.deepEqual(
    Object.values(compiled.project.targets[0].variables).map((v) => v[0]),
    ['myvariable', 'word_', 'myvariable_2', '_true'],
  );
});

test('sprite initial properties survive decompile and compile', async () => {
  const project = {
    targets: [
      {
        isStage: true,
        name: 'Stage',
        costumes: [],
        sounds: [],
        variables: {},
        lists: {},
        blocks: {},
      },
      {
        isStage: false,
        name: 'S',
        layerOrder: 7,
        visible: false,
        x: -166,
        y: -184,
        size: 300,
        direction: 125,
        rotationStyle: 'left-right',
        draggable: true,
        currentCostume: 1,
        costumes: [
          { name: 'idle', md5ext: 'a.svg' },
          { name: 'run', md5ext: 'b.svg' },
        ],
        sounds: [],
        variables: {},
        lists: {},
        blocks: {},
      },
    ],
    extensions: [],
    meta: {},
  };
  const source = decompileProject(project);
  assert.match(source, /layer: 7;/);
  assert.match(source, /visible: false;/);
  assert.match(source, /x: -166;/);
  assert.match(source, /y: -184;/);
  assert.match(source, /size: 300;/);
  assert.match(source, /direction: 125;/);
  assert.match(source, /rotationStyle: "left-right";/);
  assert.match(source, /draggable: true;/);
  assert.match(source, /costume: "run";/);

  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"></svg>');
  const compiled = await compileProject([
    { path: 'src/main.tfx', text: source },
    { path: 'src/a.svg', bytes: svg },
    { path: 'src/b.svg', bytes: svg },
  ]);
  const sprite = compiled.project.targets.find((target) => target.name === 'S');
  assert.equal(sprite.layerOrder, 7);
  assert.equal(sprite.visible, false);
  assert.equal(sprite.x, -166);
  assert.equal(sprite.y, -184);
  assert.equal(sprite.size, 300);
  assert.equal(sprite.direction, 125);
  assert.equal(sprite.rotationStyle, 'left-right');
  assert.equal(sprite.draggable, true);
  assert.equal(sprite.currentCostume, 1);
});

test('decompiled Frosty fixture parses and compiles with valid variable names', async () => {
  const base = 'test/fixtures/fx/decompiled/frosty-the-snowman-animation';
  const source = fs.readFileSync(path.join(root, base, 'src/main.tfx'), 'utf8');
  assert.doesNotThrow(() => parse(source, 'src/main.tfx'));
  assert.match(source, /let myvariable = 0;/);
  assert.match(source, /let word_ = 7;/);
  assert.match(source, /let topprize = "1000000";/);
  assert.match(source, /let Projecturl = "611000000";/);
  assert.match(source, /let pointsawarded = 0;/);
  const checked = await checkProject(fixtureFiles(base));
  assert.equal(checked.ok, true, JSON.stringify(checked.diagnostics.slice(0, 3)));
});

test('extension inspection returns metadata and caches by source hash', async () => {
  clearInspectionCache();
  const a = await inspectExtension({
    path: 'extensions/example.js',
    text: exampleExtension,
  });
  const b = await inspectExtension({
    path: 'extensions/example.js',
    text: exampleExtension,
  });
  assert.equal(a.id, 'example');
  assert.equal(a.requiresUnsandboxed, false);
  assert.ok(a.blocks.some((block) => block.name === 'example.hello'));
  assert.equal(a.sourceHash, b.sourceHash);
  assert.notEqual(a, b);
  const bytes = await inspectExtension({
    path: 'extensions/example.js',
    bytes: new TextEncoder().encode(exampleExtension),
  });
  assert.equal(bytes.id, 'example');
});

test('URL rules rewrite deprecated hosts and reject unknown schemes', () => {
  assert.equal(rewriteExtensionUrl('https://penguinmod.site/ext.js').url, 'https://penguinmod.com/ext.js');
  assert.equal(
    rewriteExtensionUrl('https://sharkpools-extensions.vercel.app/e.js').url,
    'https://sharkpool-sp.github.io/SharkPools-Extensions/e.js',
  );
  assert.equal(rewriteExtensionUrl('data:text/javascript,1').url, 'data:text/javascript,1');
  assert.throws(() => rewriteExtensionUrl('javascript:alert(1)'), /Invalid extension URL/);
});

test('local extensions are embedded and remote fetch obeys network security', async () => {
  const files = [
    {
      path: 'fx.yml',
      text: 'name: Demo\nproject:\n  extensions:\n    - extensions/example.js\n',
    },
    { path: 'extensions/example.js', text: exampleExtension },
    {
      path: 'src/main.tfx',
      text: 'sprite "Cat" {\n    let msg = "";\n    when greenFlag { msg = example.hello(); }\n}\n',
    },
  ];
  const compiled = await compileProject(files);
  assert.deepEqual(compiled.project.extensions, ['example']);
  assert.match(compiled.extensionUrls.example, /^data:text\/javascript;base64,/);

  const remote = [
    {
      path: 'fx.yml',
      text: 'name: Demo\nproject:\n  extensions:\n    - https://penguinmod.site/example.js\n',
    },
    { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
  ];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      arrayBuffer: async () => new TextEncoder().encode(exampleExtension).buffer,
    };
  };
  await assert.rejects(() => compileProject(remote, { fetch: fetchImpl }), /Network access is disabled/);
  assert.deepEqual(calls, []);
  const online = await compileProject(remote, {
    fetch: fetchImpl,
    security: { network: true },
  });
  assert.deepEqual(calls, ['https://penguinmod.com/example.js']);
  assert.match(online.extensionUrls.example, /^data:text\/javascript;base64,/);
  assert.equal(readExtensionDataUri(online.extensionUrls.example), exampleExtension);
  assert.equal(online.project.extensionURLs.example, online.extensionUrls.example);
});

test('unsandboxed extensions require config or call trust', async () => {
  const hard = `
if (!Scratch.extensions.unsandboxed) throw new Error("need unsandboxed");
class Hard { getInfo() { return { id: "hard", name: "Hard", blocks: [] }; } }
Scratch.extensions.register(new Hard());
`;
  const files = [
    {
      path: 'fx.yml',
      text: 'name: Demo\nproject:\n  extensions:\n    - extensions/hard.js\n',
    },
    { path: 'extensions/hard.js', text: hard },
    { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
  ];
  await assert.rejects(() => compileProject(files), /requires unsandboxed mode/);
  await assert.rejects(
    () =>
      compileProject([
        {
          path: 'fx.yml',
          text: 'name: Demo\nproject:\n  extensions:\n    - extensions/hard.js\n  unsandboxed:\n    - hard\n',
        },
        { path: 'extensions/hard.js', text: hard },
        { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
      ]),
    /requires unsandboxed mode/,
  );
  const trusted = await compileProject(files, { trustedExtensions: ['hard'] });
  assert.equal(trusted.extensions[0].sandboxMode, 'unsandboxed');
  const allowed = await compileProject([
    {
      path: 'fx.yml',
      text: 'name: Demo\nproject:\n  extensions:\n    - extensions/hard.js\n  unsandboxed:\n    - hard\nfx:\n  security:\n    extensions: unsandboxed\n',
    },
    { path: 'extensions/hard.js', text: hard },
    { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
  ]);
  assert.equal(allowed.extensions[0].sandboxMode, 'unsandboxed');
});

test('vendor lock hashes are checked', async () => {
  const files = [
    {
      path: 'fx.yml',
      text: 'name: Demo\nproject:\n  extensions:\n    - example\nvendor:\n  example: extensions/example.js\n',
    },
    { path: 'extensions/example.js', text: exampleExtension },
    { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
  ];
  await assert.rejects(
    () =>
      compileProject([
        ...files,
        {
          path: 'fx.lock',
          text: JSON.stringify({
            version: 1,
            extensions: {
              example: {
                source: 'extensions/example.js',
                sha256: '0'.repeat(64),
              },
            },
          }),
        },
      ]),
    /does not match .*fx\.lock/,
  );
  const good = await compileProject([
    ...files,
    {
      path: 'fx.lock',
      text: JSON.stringify({
        version: 1,
        extensions: {
          example: {
            source: 'extensions/example.js',
            sha256: sha256(new TextEncoder().encode(exampleExtension)),
          },
        },
      }),
    },
  ]);
  assert.equal(good.extensions[0].id, 'example');
});

test('test() runs project tests in the Node child runtime', async () => {
  const files = [
    ...simpleProject,
    {
      path: 'test/score.test.tfx',
      text: 'test "score increases on green flag" {\n    start();\n    step(2);\n    expect state.variable("score") == 1;\n}\n',
    },
  ];
  const report = await runTests(files, { timeout: 3000 });
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.counts.tests, 1);
  assert.equal(report.counts.passed, 1);
});

test('test() exact testSelection selects only the named tests', async () => {
  const files = [
    ...simpleProject,
    {
      path: 'test/score.test.tfx',
      text: 'test "score" {\n    start();\n    step(2);\n    expect state.variable("score") == 1;\n}\ntest "score increases on green flag" {\n    start();\n    step(2);\n    expect state.variable("score") == 1;\n}\n',
    },
  ];
  const byFile = await runTests(files, {
    timeout: 3000,
    testSelection: [{ file: 'test/score.test.tfx', name: 'score' }],
  });
  assert.equal(byFile.ok, true);
  assert.equal(byFile.counts.tests, 1);
  assert.equal(byFile.tests[0]?.name, 'score');

  const byName = await runTests(files, {
    timeout: 3000,
    testSelection: ['score increases on green flag'],
  });
  assert.equal(byName.ok, true);
  assert.equal(byName.counts.tests, 1);
  assert.equal(byName.tests[0]?.name, 'score increases on green flag');
});

test('test() runs sandboxed project extensions', async () => {
  const files = [
    {
      path: 'fx.yml',
      text: 'name: Demo\nproject:\n  extensions:\n    - extensions/example.js\n',
    },
    { path: 'extensions/example.js', text: exampleExtension },
    {
      path: 'src/main.tfx',
      text: 'sprite "Cat" {\n    let msg = "";\n    when greenFlag { msg = example.hello(); }\n}\n',
    },
    {
      path: 'test/ext.test.tfx',
      text: 'test "ext works" {\n    start();\n    step(2);\n    expect state.variable("msg") == "hi";\n}\n',
    },
  ];
  const report = await runTests(files, { timeout: 3000 });
  assert.equal(report.ok, true);
  assert.equal(report.counts.passed, 1);
});

test('run() emits output and bridges async prompt callbacks', async () => {
  const files = [
    ...simpleProject,
    {
      path: 'run/demo.run.tfx',
      text: 'let answer = "";\nfunction main() {\n    run.print("hello");\n    answer = run.prompt("name?");\n    run.print(operators.join("hi ", answer));\n}\n',
    },
  ];
  const events = [];
  const result = await run(files, {
    timeout: 3000,
    prompt: async (message) => {
      assert.equal(message, 'name?');
      return 'world';
    },
    onEvent: (event) => events.push(event),
  });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(
    events.filter((event) => event.type === 'print').map((event) => event.text),
    ['hello', 'hi world'],
  );
  assert.deepEqual(result.prompts, [{ message: 'name?', answer: 'world' }]);
});

test('sandboxed Node extensions cannot reach Node APIs or host prototypes', async () => {
  const probe = `
let escape = "";
try { escape = typeof this.constructor.constructor("return process")(); }
catch (error) { escape = "blocked:" + error.name; }
const Example = {
  getInfo() {
    return {
      id: "probe",
      name: "Probe",
      blocks: [
        { opcode: "unsandboxed", blockType: "reporter", text: "u" },
        { opcode: "escape", blockType: "reporter", text: "e" },
        { opcode: "proc", blockType: "reporter", text: "p" },
        { opcode: "fetchType", blockType: "reporter", text: "f" },
      ],
    };
  },
  unsandboxed() { return String(Scratch.extensions.unsandboxed); },
  escape() { return escape; },
  proc() { return typeof process; },
  fetchType() { return typeof fetch; },
};
Scratch.extensions.register(Example);
`;
  const files = [
    {
      path: 'fx.yml',
      text: 'project:\n  extensions:\n    - extensions/probe.js\n',
    },
    { path: 'extensions/probe.js', text: probe },
    {
      path: 'src/main.tfx',
      text: 'sprite "Cat" {\n    let a = "";\n    let b = "";\n    let c = "";\n    let d = "";\n    when greenFlag {\n        a = probe.unsandboxed();\n        b = probe.escape();\n        c = probe.proc();\n        d = probe.fetchType();\n    }\n}\n',
    },
    {
      path: 'test/sandbox.test.tfx',
      text: 'test "sandbox" {\n    start();\n    step(2);\n    expect state.variable("a") == "undefined";\n    expect state.variable("b") == "blocked:EvalError";\n    expect state.variable("c") == "undefined";\n    expect state.variable("d") == "undefined";\n}\n',
    },
  ];
  const report = await runTests(files, { timeout: 3000 });
  assert.equal(report.ok, true);
  assert.equal(report.counts.passed, 1);
});

test('real Fx examples parse, check and compile with the pen extension', async () => {
  const files = fixtureFiles('test/fixtures/fx').filter((file) => !file.path.startsWith('decompiled/'));
  const checked = await checkProject(files);
  assert.equal(checked.ok, true);
  assert.ok(checked.diagnostics.some((item) => item.code === 'FX703'));

  const compiled = await compileProject(files);
  assert.deepEqual(compiled.project.extensions, ['pen']);
  const names = compiled.project.targets.map((target) => target.name);
  assert.ok(names.includes('AllBlocks'));
  assert.ok(names.includes('Player Character'));
  assert.ok(names.includes('Painter'));
  const allBlocks = compiled.project.targets.find((target) => target.name === 'AllBlocks');
  assert.ok(Object.keys(allBlocks.blocks).length > 500);

  const player = fs.readFileSync(path.join(root, 'test/fixtures/fx/examples/player/player.tfx'), 'utf8');
  assert.match(formatSource(player), /sprite "Player Character"/);
  assert.match(decompileProject(compiled.project), /AllBlocks/);
});

test('sandboxed extension blocks get safe util, thread state and runtime snapshots', async () => {
  const probe = `
class Probe {
  getInfo() {
    return {
      id: "probe",
      name: "Probe",
      blocks: [
        { opcode: "tryUtil", blockType: "reporter", text: "u" },
        { opcode: "threadVar", blockType: "reporter", text: "t" },
        { opcode: "targets", blockType: "reporter", text: "r" },
        { opcode: "asyncHello", blockType: "reporter", text: "a" },
      ],
    };
  }
  tryUtil(args, util) {
    let fromUtil = "";
    let fromArgs = "";
    try { fromUtil = typeof util.constructor.constructor("return process")(); }
    catch (error) { fromUtil = "blocked:" + error.name; }
    try { fromArgs = typeof args.constructor.constructor("return process")(); }
    catch (error) { fromArgs = "blocked:" + error.name; }
    return fromUtil + "|" + fromArgs;
  }
  threadVar(args, util) {
    if (!util.thread.variables) util.thread.variables = Object.create(null);
    const next = (util.thread.variables.count || 0) + 1;
    util.thread.variables.count = next;
    return String(next);
  }
  targets() {
    return Scratch.vm.runtime.targets.map((target) => target.name).join(",");
  }
  asyncHello() {
    return new Promise((resolve) => setTimeout(() => resolve("later"), 5));
  }
}
Scratch.extensions.register(new Probe());
`;
  const files = [
    {
      path: 'fx.yml',
      text: 'project:\n  extensions:\n    - extensions/probe.js\n',
    },
    { path: 'extensions/probe.js', text: probe },
    {
      path: 'src/main.tfx',
      text: `
sprite "Cat" {
  let a = "";
  let b = "";
  let c = "";
  let d = "";
  let e = "";
  when greenFlag {
    a = probe.tryUtil();
    b = probe.threadVar();
    c = probe.threadVar();
    d = probe.targets();
    e = probe.asyncHello();
  }
}
`,
    },
    {
      path: 'test/probe.test.tfx',
      text: `
test "sandbox blocks" {
  start();
  step(2);
  expect state.variable("a") == "blocked:EvalError|blocked:EvalError";
  expect state.variable("b") == "1";
  expect state.variable("c") == "2";
  expect state.variable("d") == "Stage,Cat";
  repeat (10) { step(1); }
  expect state.variable("e") == "later";
}
`,
    },
  ];
  const report = await runTests(files, { timeout: 5000, slow: true });
  assert.equal(report.ok, true, JSON.stringify(report.files));
  assert.equal(report.counts.passed, 1);
});

test('run() waits for async extension blocks', async () => {
  const extension = `
class Later {
  getInfo() {
    return {
      id: "later",
      name: "Later",
      blocks: [{ opcode: "value", blockType: "reporter", text: "v" }],
    };
  }
  value() {
    return new Promise((resolve) => setTimeout(() => resolve("later"), 5));
  }
}
Scratch.extensions.register(new Later());
`;
  const files = [
    {
      path: 'fx.yml',
      text: 'project:\n  extensions:\n    - extensions/later.js\n',
    },
    { path: 'extensions/later.js', text: extension },
    { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
    {
      path: 'run/main.run.tfx',
      text: 'function main() {\n  run.print(later.value());\n}\n',
    },
  ];
  const result = await run(files, { timeout: 5000 });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(result.prints, ['later']);
});

test('sandboxed fetch callbacks do not leak host objects and allowExternalIO is forwarded', async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('hello-from-server');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const extension = `
class Net {
  getInfo() {
    return {
      id: "net",
      name: "Net",
      blocks: [{ opcode: "get", blockType: "reporter", text: "get" }],
    };
  }
  async get() {
    const response = await Scratch.fetch("http://127.0.0.1:${port}/x");
    const text = await response.text();
    let leak = "";
    try { leak = typeof response.constructor.constructor("return process")(); }
    catch (error) { leak = "blocked:" + error.name; }
    return text + "|" + leak;
  }
}
Scratch.extensions.register(new Net());
`;
  const files = [
    {
      path: 'fx.yml',
      text: 'project:\n  extensions:\n    - extensions/net.js\nfx:\n  security:\n    network: true\n',
    },
    { path: 'extensions/net.js', text: extension },
    {
      path: 'src/main.tfx',
      text: 'sprite "Cat" {\n  let answer = "";\n  when greenFlag { answer = net.get(); }\n}\n',
    },
    {
      path: 'test/net.test.tfx',
      text: `
test "fetch" {
  start();
  step(2);
  repeat (20) { step(1); }
  expect state.variable("answer") == "hello-from-server|blocked:EvalError";
}
`,
    },
  ];
  try {
    const report = await runTests(files, {
      timeout: 5000,
      slow: true,
      security: { network: true },
      allowExternalIO: true,
    });
    assert.equal(report.ok, true, JSON.stringify(report.files));
    assert.equal(report.counts.passed, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('built-in extensions and default extension URLs match the VM', async () => {
  assert.equal(isBuiltinExtension('jwKylomask'), true);
  for (const removed of ['jgJSONParsed', 'jgCostumeDrawing', 'jgAdvancedText', 'cl', 'griffpatch'])
    assert.equal(isBuiltinExtension(removed), false);

  const audio = `
class AudioStream {
  getInfo() {
    return {
      id: "audiostr",
      name: "Audio Stream",
      blocks: [{ opcode: "hello", blockType: "reporter", text: "hello" }],
    };
  }
  hello() { return "ok"; }
}
Scratch.extensions.register(new AudioStream());
`;
  const files = [
    { path: 'fx.yml', text: 'project:\n  extensions:\n    - audiostr\n' },
    { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
  ];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      arrayBuffer: async () => new TextEncoder().encode(audio).buffer,
    };
  };
  await assert.rejects(() => compileProject(files, { fetch: fetchImpl }), /Network access is disabled/);
  assert.deepEqual(calls, []);
  const compiled = await compileProject(files, {
    fetch: fetchImpl,
    security: { network: true },
  });
  assert.deepEqual(calls, ['https://extensions.turbowarp.org/turboloader/audiostream.js']);
  assert.match(compiled.extensionUrls.audiostr, /^data:text\/javascript;base64,/);
  assert.equal(readExtensionDataUri(compiled.extensionUrls.audiostr), audio);

  const builtin = await run(
    [
      {
        path: 'fx.yml',
        text: 'project:\n  extensions:\n    - jwKylomask\n',
      },
      { path: 'src/main.tfx', text: 'sprite "Cat" {}\n' },
      { path: 'run/main.run.tfx', text: 'function main() {}\n' },
    ],
    { timeout: 3000 },
  );
  assert.equal(builtin.ok, true, JSON.stringify(builtin.error));
});

test('extensions validate ids and register all branch inputs', async () => {
  const multi = `
class Multi {
  getInfo() {
    return {
      id: "multi",
      name: "Multi",
      blocks: [
        { opcode: "choose", blockType: "conditional", text: "choose", branchCount: 3 },
      ],
    };
  }
  choose() {}
}
Scratch.extensions.register(new Multi());
`;
  const inspected = await inspectExtension({
    path: 'extensions/multi.js',
    text: multi,
  });
  assert.deepEqual(inspected.blocks.find((block) => block.name === 'multi.choose').inputs, [
    'SUBSTACK',
    'SUBSTACK2',
    'SUBSTACK3',
  ]);
  await assert.rejects(
    () =>
      inspectExtension({
        path: 'extensions/bad.js',
        text: 'class Bad { getInfo() { return { id: "bad id", name: "Bad", blocks: [] }; } } Scratch.extensions.register(new Bad());',
      }),
    /Invalid extension id/,
  );
});

test('project JSON round-trips extended numbers and comments', async () => {
  const compiled = await compileProject(simpleProject);
  const text = JSON.stringify(compiled.project).slice(0, -1) + ',"customInfinity":Infinity, // keep me\n}';
  const zip = new JSZip();
  zip.file('project.json', text);
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const files = await unpack(bytes);
  assert.match(await decompileProjectFiles(bytes), /sprite "Cat"/);
  const repacked = await packProject({ ...compiled.project, extraNaN: NaN }, files);
  const output = await (await JSZip.loadAsync(repacked)).file('project.json').async('string');
  assert.match(output, /"extraNaN":NaN/);
});

test('sandboxed and trusted Node extensions see PenguinMod API parity', async () => {
  const sandboxed = `
class ProbeApi {
  getInfo() {
    return {
      id: "probeapi",
      name: "ProbeApi",
      blocks: [{ opcode: "summary", blockType: "reporter", text: "s" }],
    };
  }
  async summary() {
    const response = await Scratch.fetch("data:text/plain,ok");
    const text = await response.text();
    let external = "blocked";
    try {
      const result = await Scratch.external.fetch("data:text/plain,ok");
      external = await result.text();
    } catch (error) {}
    return [text, String(Scratch.extensions.isPenguinMod), String(await Scratch.canUnsandbox()), external].join("|");
  }
}
Scratch.extensions.register(new ProbeApi());
`;
  const trusted = `
if (!Scratch.extensions.unsandboxed) throw new Error("need unsandboxed");
class TrustedApi {
  getInfo() {
    return {
      id: "trustedapi",
      name: "TrustedApi",
      blocks: [{ opcode: "flags", blockType: "reporter", text: "f" }],
    };
  }
  async flags() {
    return [String(Scratch.extensions.isPenguinMod), String(await Scratch.canUnsandbox()), String(await Scratch.canScreenshotCamera())].join("|");
  }
}
Scratch.extensions.register(new TrustedApi());
`;
  const files = [
    {
      path: 'fx.yml',
      text: 'project:\n  extensions:\n    - extensions/probe.js\n    - extensions/trusted.js\n',
    },
    { path: 'extensions/probe.js', text: sandboxed },
    { path: 'extensions/trusted.js', text: trusted },
    {
      path: 'src/main.tfx',
      text: 'sprite "Cat" {\n  let a = "";\n  let b = "";\n  when greenFlag {\n    a = probeapi.summary();\n    b = trustedapi.flags();\n  }\n}\n',
    },
    {
      path: 'test/parity.test.tfx',
      text: 'test "parity" {\n  start();\n  step(2);\n  repeat (20) { step(1); }\n  expect state.variable("a") == "ok|undefined|false|ok";\n  expect state.variable("b") == "true|true|false";\n}\n',
    },
  ];
  const report = await runTests(files, {
    trustedExtensions: ['trustedapi'],
    timeout: 5000,
    slow: true,
  });
  assert.equal(report.ok, true, JSON.stringify(report.files));
  assert.equal(report.counts.passed, 1);
});

test('optional feature registry lists metadata and bundled source', () => {
  assert.deepEqual(optionalFeatureNames(), ['json', 'partialSprites', 'run', 'temporaryvariables', 'tests']);
  for (const name of optionalFeatureNames()) {
    const feature = getOptionalFeature(name);
    assert.equal(feature.name, name);
    assert.equal(feature.kind, feature.core ? 'core' : 'extension');
    assert.match(feature.title, /\S/);
    assert.match(feature.summary, /\S/);
  }
  const feature = getOptionalFeature('temporaryvariables');
  assert.equal(feature.kind, 'extension');
  assert.equal(feature.extensionId, 'fxTempVars');
  assert.match(optionalFeatureSource('temporaryvariables'), /id: "fxTempVars"/);
  assert.equal(optionalFeatureForExtension('fxTempVars')?.name, 'temporaryvariables');
  assert.equal(optionalFeatureForExtension('other'), null);
  assert.equal(defaultOptionalFeatureFile('temporaryvariables'), './extensions/fx-tempvars.js');
  assert.equal(defaultOptionalFeatureFile('temporaryvariables', 'libs'), './libs/fx-tempvars.js');
  assert.equal(defaultOptionalFeatureFile('tests'), null);
  const json = getOptionalFeature('json');
  assert.equal(json.kind, 'extension');
  assert.equal(json.extensionId, 'json');
  assert.equal(optionalFeatureForExtension('json')?.name, 'json');
  assert.equal(defaultOptionalFeatureFile('json'), './extensions/fx-json.js');
  assert.equal(
    sha256(optionalFeatureSource('json')),
    '3e8dfe8ee74112ee9bb79450cd7d1c954a19f9c81c7f12bd6466a41ec8f7943d',
  );
  assert.equal(optionalFeatureSource('json'), fs.readFileSync(path.join(root, 'vendor/features/fx-json.js'), 'utf8'));
  assert.throws(() => getOptionalFeature('missing'), FeatureError);
  assert.throws(() => optionalFeatureSource('tests'), /built into Fx and has no bundled extension source/);
});

test('fx.features normalizes optional features and resolves extension files', () => {
  const parsed = parseConfigText(`
fx:
  partialSprites: false
  tests:
    timeout: 900
  features:
    partialSprites: true
    tests: false
    temporaryvariables: true
`);
  assert.equal(parsed.fx.partialSprites, true);
  assert.equal(parsed.fx.tests, false);
  assert.deepEqual(parsed.features, [{ name: 'temporaryvariables', file: './extensions/fx-tempvars.js' }]);
  assert.equal(optionalFeatureEnabled(parsed, 'partialSprites'), true);
  assert.equal(optionalFeatureEnabled(parsed, 'tests'), false);
  assert.equal(optionalFeatureEnabled(parsed, 'temporaryvariables'), true);

  const custom = parseConfigText(`
fx:
  vendorDir: libs
  features:
    temporaryvariables:
      file: ./libs/custom.js
`);
  assert.deepEqual(custom.features, [{ name: 'temporaryvariables', file: './libs/custom.js' }]);
  assert.equal(resolveOptionalFeatureFile('temporaryvariables', true, 'libs'), './libs/fx-tempvars.js');
  assert.throws(
    () => parseConfigText('fx:\n  features:\n    missing: true\n'),
    /not a known feature and needs a file path/,
  );
  assert.throws(
    () => parseConfigText('fx:\n  features:\n    temporaryvariables: {}\n'),
    /must be true, false, a file path/,
  );

  const disabled = parseConfigText(`
features:
  temporaryvariables: ./extensions/custom.js
fx:
  features:
    temporaryvariables: false
`);
  assert.deepEqual(disabled.features, []);
});

test('optional features enable, update and disable through a virtual file set', () => {
  const vfs = createMemoryFs({
    'fx.yml': 'project:\n  name: Demo\n# keep this comment\n',
  });
  const enabled = enableOptionalFeature(vfs, { name: 'temporaryvariables' });
  assert.equal(enabled.changed, true);
  assert.equal(enabled.configChanged, true);
  assert.equal(enabled.file, './extensions/fx-tempvars.js');
  assert.equal(vfs.readText('/extensions/fx-tempvars.js'), optionalFeatureSource('temporaryvariables'));
  assert.match(vfs.readText('/fx.yml'), /# keep this comment/);
  assert.equal(optionalFeatureEnabled(parseConfigText(vfs.readText('/fx.yml')), 'temporaryvariables'), true);

  const again = enableOptionalFeature(vfs, { name: 'temporaryvariables' });
  assert.equal(again.changed, false);
  assert.equal(again.configChanged, false);

  vfs.writeText('/extensions/fx-tempvars.js', '// edited copy\n');
  assert.throws(() => enableOptionalFeature(vfs, { name: 'temporaryvariables' }), /different contents/);
  const dry = updateOptionalFeature(vfs, {
    name: 'temporaryvariables',
    dryRun: true,
  });
  assert.equal(dry.changed, true);
  assert.equal(vfs.readText('/extensions/fx-tempvars.js'), '// edited copy\n');
  const updated = updateOptionalFeature(vfs, {
    name: 'temporaryvariables',
  });
  assert.equal(updated.changed, true);
  assert.equal(vfs.readText('/extensions/fx-tempvars.js'), optionalFeatureSource('temporaryvariables'));

  vfs.writeText('/extensions/fx-tempvars.js', '// user owned\n');
  const kept = disableOptionalFeature(vfs, { name: 'temporaryvariables' });
  assert.equal(kept.fileRemoved, false);
  assert.equal(kept.filePreserved, true);
  assert.equal(vfs.readText('/extensions/fx-tempvars.js'), '// user owned\n');
  assert.deepEqual(parseConfigText(vfs.readText('/fx.yml')).features, []);

  vfs.remove('/extensions/fx-tempvars.js');
  vfs.writeText('/fx.yml', 'project:\n  name: Demo\n');
  enableOptionalFeature(vfs, { name: 'temporaryvariables' });
  const removed = disableOptionalFeature(vfs, { name: 'temporaryvariables' });
  assert.equal(removed.fileRemoved, true);
  assert.equal(vfs.exists('/extensions/fx-tempvars.js'), false);
});

test('core optional features enable and disable without losing settings', () => {
  const vfs = createMemoryFs({
    'fx.yml': `project:
  name: Demo
# keep this comment
fx:
  features:
    tests:
      timeout: 500
    partialSprites: true
`,
  });
  const disabled = disableOptionalFeature(vfs, { name: 'tests' });
  assert.equal(disabled.changed, true);
  assert.equal(disabled.configChanged, true);
  assert.equal(parseConfigText(vfs.readText('/fx.yml')).fx.tests, false);
  assert.match(vfs.readText('/fx.yml'), /# keep this comment/);
  assert.match(vfs.readText('/fx.yml'), /timeout: 500/);

  const enabled = enableOptionalFeature(vfs, { name: 'tests' });
  assert.equal(enabled.changed, true);
  const tests = parseConfigText(vfs.readText('/fx.yml')).fx.tests;
  assert.equal(tests.enabled, true);
  assert.equal(tests.timeout, 500);

  const noop = disableOptionalFeature(vfs, { name: 'run' });
  assert.equal(noop.changed, false);
  const run = enableOptionalFeature(vfs, { name: 'run' });
  assert.equal(run.configChanged, true);
  assert.equal(parseConfigText(vfs.readText('/fx.yml')).fx.run.enabled, true);
  assert.throws(() => updateOptionalFeature(vfs, { name: 'run' }), /built into Fx/);
});

test('optional feature config migration moves legacy settings and respects conflicts', () => {
  const text = `project:
  name: Demo

fx:
  partialSprites: true
  run:
    timeout: 100

features:
  temporaryvariables: ./extensions/fx-tempvars.js
  tests: ./extensions/tests.js
`;
  const vfs = createMemoryFs({ 'fx.yml': text });
  const dry = migrateOptionalFeatureConfig(vfs, { dryRun: true });
  assert.equal(dry.changed, true);
  assert.deepEqual(dry.conflicts, ['tests']);
  assert.equal(vfs.readText('/fx.yml'), text);

  const result = migrateOptionalFeatureConfig(vfs);
  assert.equal(result.changed, true);
  assert.deepEqual(result.migrated, ['partialSprites', 'run', 'temporaryvariables']);
  assert.deepEqual(result.conflicts, ['tests']);
  const migrated = vfs.readText('/fx.yml');
  assert.doesNotMatch(migrated, /^ {2}run:/m);
  assert.doesNotMatch(migrated, /^ {2}partialSprites: true$/m);
  assert.match(migrated, /^features:\n {2}tests: \.\/extensions\/tests\.js/m);
  const parsed = parseConfigText(migrated);
  assert.equal(parsed.fx.partialSprites, true);
  assert.equal(parsed.fx.run.timeout, 100);
  assert.deepEqual(parsed.features, [
    { name: 'tests', file: './extensions/tests.js' },
    { name: 'temporaryvariables', file: './extensions/fx-tempvars.js' },
  ]);
});

test('optional feature files must stay inside the project directory', () => {
  const vfs = createMemoryFs({
    'fx.yml': 'fx:\n  features:\n    temporaryvariables: ../outside.js\n',
  });
  assert.throws(() => disableOptionalFeature(vfs, { name: 'temporaryvariables' }), /inside the project directory/);
  assert.equal(parseConfigText(vfs.readText('/fx.yml')).features.length, 1);
  assert.throws(
    () =>
      enableOptionalFeature(vfs, {
        name: 'temporaryvariables',
        vendorDir: '../outside',
      }),
    /inside the project directory/,
  );
});

test('missing temporary variables feature points at the optional feature', async () => {
  await assert.rejects(
    () =>
      compileProject([
        {
          path: 'src/main.tfx',
          text: 'sprite "Cat" { when greenFlag { thread let n = 1; } }',
        },
      ]),
    /Enable the temporaryvariables feature in the project config/,
  );
});

test('json feature enables, updates and refuses extension conflicts', () => {
  const parsed = parseConfigText('fx:\n  features:\n    json: true\n');
  assert.deepEqual(parsed.features, [{ name: 'json', file: './extensions/fx-json.js' }]);
  assert.equal(optionalFeatureEnabled(parsed, 'json'), true);

  const vfs = createMemoryFs({
    'fx.yml': 'project:\n  name: Demo\n# keep this comment\n',
  });
  const enabled = enableOptionalFeature(vfs, { name: 'json' });
  assert.equal(enabled.changed, true);
  assert.equal(enabled.file, './extensions/fx-json.js');
  assert.equal(vfs.readText('/extensions/fx-json.js'), optionalFeatureSource('json'));
  assert.match(vfs.readText('/fx.yml'), /# keep this comment/);
  assert.equal(optionalFeatureEnabled(parseConfigText(vfs.readText('/fx.yml')), 'json'), true);
  const again = enableOptionalFeature(vfs, { name: 'json' });
  assert.equal(again.changed, false);

  vfs.writeText('/extensions/fx-json.js', '// edited copy\n');
  assert.throws(() => enableOptionalFeature(vfs, { name: 'json' }), /different contents/);
  assert.equal(updateOptionalFeature(vfs, { name: 'json' }).changed, true);
  assert.equal(vfs.readText('/extensions/fx-json.js'), optionalFeatureSource('json'));

  assert.throws(
    () =>
      enableOptionalFeature(
        createMemoryFs({
          'fx.yml': 'project:\n  extensions:\n    - json\n',
        }),
        { name: 'json' },
      ),
    /already declares extension "json" in project.extensions/,
  );
  assert.throws(
    () =>
      enableOptionalFeature(
        createMemoryFs({
          'fx.yml': 'vendor:\n  json: extensions/json.js\n',
        }),
        { name: 'json' },
      ),
    /already declares extension "json" in vendor/,
  );
  assert.throws(
    () =>
      enableOptionalFeature(
        createMemoryFs({
          'fx.yml': 'features:\n  json: ./extensions/custom.js\n',
        }),
        { name: 'json' },
      ),
    /old features list/,
  );
});

test('duplicate json extension sources are skipped with a warning', async () => {
  const source = optionalFeatureSource('json');
  const compiled = await compileProject([
    {
      path: 'fx.yml',
      text: 'project:\n  name: Demo\nvendor:\n  json: extensions/vendor-json.js\nfx:\n  features:\n    json: ./extensions/fx-json.js\n',
    },
    { path: 'extensions/vendor-json.js', text: source },
    { path: 'extensions/fx-json.js', text: source },
    { path: 'src/main.tfx', text: 'let x = 1;\n' },
  ]);
  assert.deepEqual(compiled.project.extensions, ['json']);
  assert.ok(
    compiled.warnings.some((warning) => /was skipped because extension "json" is already loaded/.test(warning)),
    JSON.stringify(compiled.warnings),
  );
});

test('missing json feature points at the optional feature', async () => {
  await assert.rejects(
    () =>
      compileProject([
        {
          path: 'fx.yml',
          text: 'project:\n  name: Demo\n',
        },
        {
          path: 'src/main.tfx',
          text: 'let data = { name: "Ada" };\nwhen greenFlag {\n    looks.say(data.name);\n}\n',
        },
      ]),
    /Enable the json feature in the project config/,
  );
});

test('json syntax formats, compiles, decompiles and round-trips', async () => {
  const source = `let player = {
    "high score": 100,
    name: "Ada",
    tags: ["fast", "sharp"],
    nested: { a: 1, b: [2, 3] }
};
let total = 0;
when greenFlag {
    total = player.nested.b[2];
    player.nested.a = total + 1;
    player["high score"] += 5;
    delete player.tags[1];
    player.name = operators.join(player.nested.b[1], "!");
}
`;
  const formatted = formatSource(source, 'main.tfx');
  assert.match(formatted, /let player = \{\n {4}"high score": 100,\n {4}name: "Ada",/);
  assert.equal(formatSource(formatted, 'main.tfx'), formatted);

  const files = [
    {
      path: 'fx.yml',
      text: 'project:\n  name: Demo\nfx:\n  features:\n    json: true\n',
    },
    { path: 'extensions/fx-json.js', text: optionalFeatureSource('json') },
    { path: 'src/main.tfx', text: source },
  ];
  const compiled = await compileProject(files);
  const stage = compiled.project.targets.find((target) => target.isStage);
  const count = (target) => {
    const counts = {};
    for (const block of Object.values(target.blocks))
      if (block.opcode.startsWith('json_')) counts[block.opcode] = (counts[block.opcode] ?? 0) + 1;
    return counts;
  };
  const counts = count(stage);
  assert.deepEqual(counts, {
    json_get: 7,
    json_arrayGet: 2,
    json_set: 5,
    json_arrayDelete: 1,
  });

  const decompiled = decompileProject(compiled.project);
  assert.match(decompiled, /total = player\.nested\.b\[2\];/);
  assert.match(decompiled, /player\.tags = json\.arrayDelete\(1, player\.tags\);/);
  assert.match(decompiled, /player\["high score"\] = \(player\["high score"\] \+ 5\);/);
  assert.match(decompiled, /player\.nested = json\.set/);

  const assets = [...compiled.assets].map(([name, bytes]) => ({
    path: `src/${name}`,
    bytes,
  }));
  const recompiled = await compileProject([
    { path: 'fx.yml', text: files[0].text },
    { path: 'extensions/fx-json.js', text: files[1].text },
    { path: 'src/main.tfx', text: decompiled },
    ...assets,
  ]);
  assert.deepEqual(count(recompiled.project.targets.find((target) => target.isStage)), counts);

  const base = files.slice(0, 2);
  await assert.rejects(
    () =>
      compileProject([
        ...base,
        {
          path: 'src/main.tfx',
          text: 'let data = { a: 1 };\nlet key = "a";\nwhen greenFlag { data[key] = 2; }\n',
        },
      ]),
    /need a string or number literal/,
  );
  await assert.rejects(
    () =>
      compileProject([
        ...base,
        {
          path: 'src/main.tfx',
          text: 'let label = "x";\nlet data = { fixed: 1, dynamic: label };\n',
        },
      ]),
    /must be constant/,
  );
});

test('json syntax compiles to blocks that run with the bundled extension', async () => {
  const source = `let data = {
    n: 3,
    flag: true,
    text: "hi",
    items: [1, false, null]
};
let label = "x";
let obj = { fixed: 1, dynamic: "start" };
let arr = ["start", 2];
let copy = "";
let item = "";
let n = "";
let isObject = false;
let changed = "";
let outObj = "";
let outArr = "";

when greenFlag {
    copy = data;
    item = data.items[2];
    n = data.n;
    isObject = json.is(data, "Object");
    data.n += 2;
    data.items[3] = "x";
    data["extra key"] = 7;
    delete data.flag;
    changed = data;
    obj = { a: 1, b: label };
    arr = [label, 2];
    outObj = obj;
    outArr = arr;
}
`;
  const files = [
    {
      path: 'fx.yml',
      text: 'project:\n  name: Demo\nfx:\n  features:\n    json: true\n',
    },
    { path: 'extensions/fx-json.js', text: optionalFeatureSource('json') },
    { path: 'src/main.tfx', text: source },
    {
      path: 'test/json.test.tfx',
      text: `test "json values" {
    start();
    step(3);
    expect state.variable("copy") == "{\\"n\\":3,\\"flag\\":true,\\"text\\":\\"hi\\",\\"items\\":[1,false,null]}";
    expect state.variable("item") == "false";
    expect state.variable("n") == "3";
    expect state.variable("isObject") == "true";
    expect state.variable("changed") == "{\\"n\\":\\"5\\",\\"text\\":\\"hi\\",\\"items\\":[1,false,\\"x\\"],\\"extra key\\":\\"7\\"}";
    expect state.variable("outObj") == "{\\"a\\":1,\\"b\\":\\"x\\"}";
    expect state.variable("outArr") == "[\\"x\\",2]";
}
`,
    },
  ];
  const report = await runTests(files, { timeout: 8000 });
  assert.equal(report.ok, true, JSON.stringify(report.files));
});

test('lint reports json syntax without the json extension', () => {
  const source = 'let data = { a: 1 };\nwhen greenFlag {\n    looks.say(data.a);\n}\n';
  const diagnostics = lintSource(source, {
    file: 'src/main.tfx',
    declaredExtensions: ['example'],
    extensionCatalog: {
      'example.hello': {
        extension: 'example',
        opcode: 'example_hello',
        kind: 'reporter',
        inputs: {},
      },
    },
  });
  assert.ok(
    diagnostics.some(
      (diagnostic) =>
        diagnostic.ruleId === 'FX709' && /Enable the json feature in the project config/.test(diagnostic.message),
    ),
    JSON.stringify(diagnostics),
  );
  const withJson = lintSource(source, {
    file: 'src/main.tfx',
    declaredExtensions: ['json'],
    extensionCatalog: {
      'json.get': { extension: 'json', opcode: 'json_get' },
    },
  });
  assert.equal(
    withJson.some((diagnostic) => diagnostic.ruleId === 'FX709'),
    false,
    JSON.stringify(withJson),
  );
});
