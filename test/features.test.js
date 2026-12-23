import assert from 'node:assert/strict';
import { test } from 'rstack/test';
import {
  analyzeProject,
  auditExtensionCapabilities,
  buildProject,
  checkProject,
  compileProject,
  CONFIG_KEYS,
  CONFIG_FX_KEYS,
  CONFIG_LINT_KEYS,
  CONFIG_LINT_LEVELS,
  CONFIG_PROJECT_ALIASES,
  CONFIG_PROJECT_KEYS,
  CONFIG_RUN_KEYS,
  CONFIG_SECURITY_KEYS,
  CONFIG_SECURITY_MODES,
  CONFIG_TEST_KEYS,
  CONFIG_TOP_LEVEL_ALIASES,
  CONFIG_TOP_LEVEL_KEYS,
  CONFIG_VENDOR_KEYS,
  DEFAULT_RUN,
  DEFAULT_TESTS,
  LINT_CATEGORIES,
  LINT_META_RULE_IDS,
  LINT_PRESET_NAMES,
  LINT_PRESETS,
  LINT_RULES,
  LINT_SEVERITIES,
  parseConfigText,
  createMemoryFs,
  createProjectSession,
  detectExtensionCapabilities,
  diffProjects,
  inspectExtension,
  lockEntryForExtension,
  mergeProjects,
  readLock,
  run,
  sha256,
  test as runProjectTests,
  validateConfigText,
  verifyBuild,
} from '../dist/index.js';

const simpleProject = [
  { path: 'fx.yml', text: 'name: Demo\n' },
  {
    path: 'src/main.tfx',
    text: 'sprite "Cat" {\n    let score = 0;\n    when greenFlag {\n        score = score + 1;\n    }\n}\n',
  },
];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

test('source maps locate compiled blocks and runtime failures', async () => {
  const files = [
    ...simpleProject,
    {
      path: 'run/main.run.tfx',
      text: 'function main() {\n    run.error("boom");\n}\n',
    },
  ];
  const compiled = await compileProject(files, {
    runMode: true,
    sources: [
      { path: 'src/main.tfx', text: simpleProject[1].text },
      {
        path: 'run/main.run.tfx',
        text: 'function main() {\n    run.error("boom");\n}\n',
      },
    ],
  });
  const blocks = Object.entries(compiled.sourceMap.blocks);
  assert.ok(blocks.length > 0);
  assert.ok(blocks.some(([, block]) => block.file === 'src/main.tfx' && block.line >= 1));
  assert.ok(blocks.some(([, block]) => block.file === 'run/main.run.tfx' && block.line === 2 && block.column >= 1));

  const result = await run(files, { timeout: 3000 });
  assert.equal(result.ok, false);
  assert.equal(result.error.name, 'RunError');
  assert.equal(result.error.file, 'run/main.run.tfx');
  assert.equal(result.error.line, 2);
  assert.ok(result.error.message.includes('run/main.run.tfx:2'));
});

test('analyzeProject returns symbols, references and unresolved calls', () => {
  const files = [
    { path: 'fx.yml', text: 'name: Demo\n' },
    {
      path: 'src/main.tfx',
      text: [
        'let score = 0;',
        'sprite "Cat" {',
        '    let local = "";',
        '    function helper(value) {',
        '        score = score + value;',
        '        return score;',
        '    }',
        '    when greenFlag {',
        '        local = helper(2);',
        '        missingBlock();',
        '        run.print(local);',
        '    }',
        '    function ask() {',
        '        return local;',
        '    }',
        '}',
      ].join('\n'),
    },
    {
      path: 'test/sample.test.tfx',
      text: 'test "works" {\n    start();\n    step(1);\n    expect state.variable("score") == 1;\n}\n',
    },
  ];
  const analysis = analyzeProject(files);
  assert.ok(analysis.symbols.some((symbol) => symbol.name === 'score' && symbol.kind === 'variable'));
  assert.ok(analysis.symbols.some((symbol) => symbol.name === 'local' && symbol.target === 'Cat'));
  assert.ok(analysis.symbols.some((symbol) => symbol.name === 'helper' && symbol.kind === 'function'));
  assert.ok(analysis.symbols.some((symbol) => symbol.kind === 'parameter' && symbol.container === 'helper'));
  assert.ok(analysis.symbols.some((symbol) => symbol.kind === 'test' && symbol.name === 'works'));
  assert.ok(analysis.symbols.some((symbol) => symbol.kind === 'sprite' && symbol.name === 'Cat'));

  const helperRef = analysis.references.find((reference) => reference.name === 'helper' && reference.kind === 'call');
  assert.ok(helperRef?.resolved);
  assert.ok(helperRef.symbolId);
  assert.ok(analysis.byName.helper[0].references.includes(helperRef));

  const localRead = analysis.references.find(
    (reference) => reference.name === 'local' && reference.kind === 'read' && reference.container === 'ask',
  );
  assert.ok(localRead?.resolved);
  assert.equal(localRead.target, 'Cat');

  const printRef = analysis.references.find((reference) => reference.name === 'run.print');
  assert.ok(printRef?.catalog);
  assert.ok(printRef.resolved);

  assert.ok(analysis.unresolved.some((reference) => reference.name === 'missingBlock'));
  assert.ok(
    analysis.references.some(
      (reference) => reference.name === 'state.variable' && reference.builtin && reference.resolved,
    ),
  );
  assert.equal(analysis.diagnostics.length, 0);
});

test('createProjectSession caches work and skips test-only invalidation', async () => {
  const files = [
    ...simpleProject,
    {
      path: 'test/score.test.tfx',
      text: 'test "score" {\n    start();\n    step(1);\n    expect state.variable("score") == 1;\n}\n',
    },
  ];
  const session = createProjectSession(files);

  const compiled = await session.compile();
  const compiledAgain = await session.compile();
  assert.equal(compiledAgain, compiled);
  assert.equal(session.stats.compileCalls, 2);
  assert.equal(session.stats.compileHits, 1);

  const built = await session.build();
  const builtAgain = await session.build();
  assert.equal(builtAgain, built);
  assert.equal(session.stats.buildHits, 1);
  assert.ok(built.manifest);

  const checked = await session.check();
  const checkedAgain = await session.check();
  assert.equal(checkedAgain, checked);
  assert.equal(session.stats.checkHits, 1);

  const testUpdate = session.update([
    {
      path: 'test/score.test.tfx',
      text: 'test "two" {\n    expect 1 == 1;\n}\n',
    },
  ]);
  assert.equal(testUpdate.affected, false);
  assert.deepEqual(testUpdate.changed, ['test/score.test.tfx']);
  const afterTestEdit = await session.compile();
  assert.equal(afterTestEdit, compiled);
  assert.equal(session.stats.compileHits, 2);

  const sourceUpdate = session.update([
    {
      path: 'src/main.tfx',
      text: 'sprite "Cat" {\n    let score = 0;\n    when greenFlag {\n        score = score + 2;\n    }\n}\n',
    },
  ]);
  assert.equal(sourceUpdate.affected, true);
  const afterSourceEdit = await session.compile();
  assert.notEqual(afterSourceEdit, compiled);
  assert.equal(session.stats.compileCalls, 4);
  const rebuilt = await session.build();
  assert.notEqual(rebuilt, built);
  assert.equal(session.stats.buildCalls, 3);

  const removed = session.remove(['test/score.test.tfx']);
  assert.deepEqual(removed.removed, ['test/score.test.tfx']);
  assert.equal(removed.affected, false);
  assert.ok(!session.files.includes('test/score.test.tfx'));
  assert.ok(session.files.includes('src/main.tfx'));
});

test('tests support prompts, host blocks, prints and endpoint adapters', async () => {
  const files = [
    { path: 'fx.yml', text: 'name: Demo\n' },
    {
      path: 'src/main.tfx',
      text: [
        'let answer = "";',
        'let runAnswer = "";',
        'let hostResult = "";',
        'sprite "Cat" {',
        '    function askRun() {',
        '        runAnswer = run.prompt("run?");',
        '    }',
        '    function callHost() {',
        '        hostResult = host.call("fake", "echo", "{}");',
        '    }',
        '    function failAssert() {',
        '        run.assert(false, "nope");',
        '    }',
        '    when greenFlag {',
        '        run.print("hello");',
        '        sensing.askAndWait("name?");',
        '        answer = sensing.answer();',
        '    }',
        '}',
      ].join('\n'),
    },
  ];

  const promptTest = [
    ...files,
    {
      path: 'test/prompt.test.tfx',
      text: [
        'test "prompts" {',
        '    start();',
        '    step(3);',
        '    Cat.askRun();',
        '    expect state.variable("answer") == "Ada";',
        '    expect state.variable("runAnswer") == "R";',
        '}',
      ].join('\n'),
    },
  ];
  const report = await runProjectTests(promptTest, {
    timeout: 5000,
    prompt: { 'name?': 'Ada', 'run?': 'R' },
  });
  assert.equal(report.ok, true);
  assert.equal(report.counts.passed, 1);
  const outcome = report.tests[0];
  assert.deepEqual(outcome.prints, ['hello']);
  assert.deepEqual(outcome.prompts, [
    { message: 'name?', answer: 'Ada' },
    { message: 'run?', answer: 'R' },
  ]);

  let asyncPromptCalls = 0;
  const asyncReport = await runProjectTests(promptTest, {
    timeout: 5000,
    prompt: async (message) => {
      asyncPromptCalls += 1;
      return new Promise((resolve) => setTimeout(() => resolve(message === 'name?' ? 'Ada' : 'R'), 5));
    },
  });
  assert.equal(asyncReport.ok, true);
  assert.equal(asyncPromptCalls, 2);
  assert.equal(asyncReport.tests[0].prompts[0].answer, 'Ada');

  const hostTest = [
    ...files,
    {
      path: 'test/host.test.tfx',
      text: 'test "host" {\n    Cat.callHost();\n    expect state.variable("hostResult") != "";\n}\n',
    },
  ];
  const calls = [];
  const hostReport = await runProjectTests(hostTest, {
    timeout: 5000,
    endpointHost: {
      async hostCall({ name, method, args }) {
        calls.push({ name, method, args });
        return { pong: true };
      },
    },
    endpointGrants: { host: { fake: ['echo'] } },
  });
  assert.equal(hostReport.ok, true);
  assert.deepEqual(calls, [{ name: 'fake', method: 'echo', args: {} }]);

  const assertFailure = await runProjectTests(
    [
      ...files,
      {
        path: 'test/fail.test.tfx',
        text: 'test "assert" {\n    Cat.failAssert();\n}\n',
      },
    ],
    { timeout: 5000 },
  );
  assert.equal(assertFailure.ok, false);
  assert.equal(assertFailure.counts.failed, 1);
  assert.equal(assertFailure.tests[0].error.name, 'AssertionError');
  assert.ok(assertFailure.tests[0].error.message.includes('nope'));
});

test('extension capability audit reports permissions, unsupported APIs and lock metadata', async () => {
  const probe = `
    const unused = () => {
      fetch("https://example.test");
      document.createElement("div");
      eval("1 + 1");
      localStorage.getItem("k");
      new Worker("worker.js");
      Scratch.external.importModule("x");
    };
  `;
  const detected = detectExtensionCapabilities(probe);
  assert.equal(detected.capabilities.network, true);
  assert.equal(detected.capabilities.dom, true);
  assert.equal(detected.capabilities.eval, true);
  assert.equal(detected.capabilities.storage, true);
  assert.equal(detected.capabilities.workers, true);
  assert.equal(detected.capabilities.externalResources, true);
  assert.ok(detected.permissions.includes('network'));
  assert.ok(detected.apis.includes('fetch'));
  assert.ok(detected.unsupported.includes('Scratch.external.importModule'));

  const extensionSource = `
    const marker = function () { if (false) fetch("x"); };
    class Cap {
      getInfo() {
        return {
          id: "cap",
          name: "Cap",
          blocks: [{ opcode: "hello", blockType: "reporter", text: "hello" }],
        };
      }
      hello() { return "hi"; }
    }
    Scratch.extensions.register(new Cap());
  `;
  const inspected = await inspectExtension(extensionSource);
  assert.equal(inspected.capabilities.capabilities.network, true);
  assert.ok(inspected.capabilities.apis.includes('fetch'));

  const compiled = await compileProject([
    {
      path: 'fx.yml',
      text: 'name: Demo\nproject:\n  extensions:\n    - extensions/cap.js\n',
    },
    { path: 'extensions/cap.js', text: extensionSource },
    {
      path: 'src/main.tfx',
      text: 'let msg = "";\nsprite "Cat" {\n    when greenFlag {\n        msg = cap.hello();\n    }\n}\n',
    },
  ]);
  assert.equal(compiled.extensions[0].id, 'cap');
  assert.equal(compiled.extensions[0].capabilities.capabilities.network, true);

  const audit = auditExtensionCapabilities([
    {
      id: 'cap',
      name: 'cap',
      label: 'cap.js',
      builtin: false,
      sandboxMode: 'worker',
      trusted: false,
      requiresUnsandboxed: false,
      source: extensionSource,
      blocks: [{ kind: 'reporter' }],
      catalog: {},
      infos: [],
      capabilities: detected,
    },
  ]);
  assert.ok(audit.required.includes('network'));
  assert.equal(audit.extensions[0].blockKinds.total, 1);
  assert.ok(audit.risks.some((risk) => risk.capability === 'network'));

  const lockText = JSON.stringify({
    version: 1,
    extensions: {
      cap: {
        source: 'extensions/cap.js',
        sha256: sha256(new TextEncoder().encode(extensionSource)),
        capabilities: { network: true },
      },
    },
  });
  const lockFs = createMemoryFs({ 'fx.lock': lockText });
  const lock = readLock(lockFs, '/');
  const entry = lockEntryForExtension(lock, { id: 'cap' });
  assert.equal(entry?.name, 'cap');
  assert.deepEqual(entry?.entry.capabilities, { network: true });
});

test('config diagnostics report unknown keys, legacy keys and did-you-mean hints', async () => {
  const text = [
    'name: Demo',
    'project:',
    '  interpolate: true',
    '  fps: 30',
    'fx:',
    '  version: "3.0.0"',
    '  partialSprite: true',
    '  unknownThing: 1',
    '',
  ].join('\n');
  const diagnostics = validateConfigText(text, { file: 'fx.yml' });
  assert.equal(
    diagnostics.some((diagnostic) => diagnostic.key === 'version'),
    false,
  );
  const legacyName = diagnostics.find((diagnostic) => diagnostic.code === 'FX711' && diagnostic.key === 'name');
  assert.ok(legacyName);
  assert.equal(legacyName.suggestion, 'project.name');
  assert.equal(legacyName.line, 1);
  const legacyInterpolate = diagnostics.find(
    (diagnostic) => diagnostic.code === 'FX711' && diagnostic.key === 'interpolate',
  );
  assert.ok(legacyInterpolate);
  assert.equal(legacyInterpolate.suggestion, 'interpolation');
  assert.equal(legacyInterpolate.line, 3);
  const typo = diagnostics.find((diagnostic) => diagnostic.code === 'FX710' && diagnostic.key === 'partialSprite');
  assert.ok(typo);
  assert.ok(typo.message.includes('partialSprites'));
  assert.equal(typo.line, 7);

  const checked = await checkProject([
    { path: 'fx.yml', text },
    { path: 'src/main.tfx', text: 'sprite "Cat" { }\n' },
  ]);
  assert.ok(checked.diagnostics.some((diagnostic) => diagnostic.code === 'FX710'));
  assert.ok(checked.diagnostics.some((diagnostic) => diagnostic.code === 'FX711'));

  await assert.rejects(
    () =>
      compileProject([
        {
          path: 'fx.yml',
          text: 'name: Demo\nfx:\n  tests:\n    tiemout: 5\n',
        },
        { path: 'src/main.tfx', text: 'sprite "Cat" { }\n' },
      ]),
    /Did you mean "timeout"/,
  );
});

test('lint and config metadata are exported for editor hosts', () => {
  assert.ok(Object.keys(LINT_RULES).length > 0);
  assert.ok(LINT_RULES.FX201);
  assert.equal(LINT_RULES.FX201.category, 'names');
  assert.equal(LINT_CATEGORIES.names, 'Names and scope');
  assert.ok(LINT_SEVERITIES.includes('warning'));
  assert.ok(LINT_PRESET_NAMES.includes('recommended'));
  assert.ok(LINT_PRESETS.recommended.includes('FX201'));
  assert.ok(LINT_META_RULE_IDS.includes('FX000'));

  assert.ok(CONFIG_TOP_LEVEL_KEYS.includes('project'));
  assert.equal(CONFIG_TOP_LEVEL_ALIASES.name, 'project.name');
  assert.ok(CONFIG_PROJECT_KEYS.includes('interpolation'));
  assert.equal(CONFIG_PROJECT_ALIASES.interpolate, 'interpolation');
  assert.ok(CONFIG_FX_KEYS.includes('libraries'));
  assert.ok(CONFIG_VENDOR_KEYS.includes('url'));
  assert.deepEqual(CONFIG_LINT_KEYS, ['extends', 'rules']);
  assert.ok(CONFIG_LINT_LEVELS.includes('off'));
  assert.ok(CONFIG_SECURITY_KEYS.includes('extensions'));
  assert.ok(CONFIG_SECURITY_MODES.includes('unsandboxed'));
  assert.deepEqual(CONFIG_TEST_KEYS, ['enabled', ...Object.keys(DEFAULT_TESTS)]);
  assert.deepEqual(CONFIG_RUN_KEYS, ['enabled', ...Object.keys(DEFAULT_RUN)]);
  for (const key of ['project', 'fx', 'vendor', 'lint', 'security', 'tests', 'run']) {
    assert.ok(Array.isArray(CONFIG_KEYS[key]));
  }
});

test('YAML parse errors include line and column in diagnostics and project checks', async () => {
  const text = 'project:\n  name: [\n';
  const diagnostics = validateConfigText(text, { file: 'fx.yml' });
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].severity, 'error');
  assert.equal(diagnostics[0].code, 'FX000');
  assert.equal(diagnostics[0].file, 'fx.yml');
  assert.equal(diagnostics[0].line, 3);
  assert.equal(diagnostics[0].column, 1);
  assert.match(diagnostics[0].message, /Invalid YAML/);

  assert.throws(
    () => parseConfigText(text),
    (error) => error.code === 'FX000' && error.line === 3 && error.column === 1 && /Invalid YAML/.test(error.message),
  );

  const checked = await checkProject([
    { path: 'fx.yml', text },
    { path: 'src/main.tfx', text: simpleProject[1].text },
  ]);
  const configError = checked.diagnostics.find((diagnostic) => diagnostic.code === 'FX000');
  assert.ok(configError);
  assert.equal(configError.severity, 'error');
  assert.equal(configError.file, 'fx.yaml');
  assert.equal(configError.line, 3);
  assert.equal(configError.column, 1);
  assert.match(configError.message, /Invalid YAML/);
});

test('build manifests are deterministic and verifyBuild reports mismatches', async () => {
  const built = await buildProject(simpleProject);
  assert.ok(built.manifest);
  assert.equal(built.manifest.version, 1);
  assert.ok(built.manifest.archive.size > 0);
  assert.ok(built.manifest.files.some((entry) => entry.path === 'project.json'));
  assert.ok(built.manifest.project.targets.includes('Cat'));
  assert.ok(built.manifest.project.blocks > 0);
  assert.equal(built.manifest.sources['src/main.tfx'], sha256(new TextEncoder().encode(simpleProject[1].text)));
  assert.ok(built.manifest.files.every((entry, index, list) => index === 0 || list[index - 1].path <= entry.path));

  const verified = await verifyBuild(built.archive, built.manifest);
  assert.equal(verified.ok, true);
  assert.equal(verified.files.ok, true);
  assert.equal(verified.mismatches.length, 0);
  assert.equal(verified.reasons.length, 0);

  const rebuilt = await buildProject(simpleProject);
  assert.deepEqual(rebuilt.manifest, built.manifest);

  const tampered = clone(built.manifest);
  tampered.files[0].sha256 = '0'.repeat(64);
  const badFile = await verifyBuild(built.archive, tampered);
  assert.equal(badFile.ok, false);
  assert.equal(badFile.files.ok, false);
  assert.ok(badFile.mismatches.some((entry) => entry.kind === 'changed'));

  const other = await buildProject([
    { path: 'fx.yml', text: 'name: Other\n' },
    { path: 'src/main.tfx', text: 'sprite "Dog" { }\n' },
  ]);
  const badArchive = await verifyBuild(other.archive, built.manifest);
  assert.equal(badArchive.ok, false);
  assert.equal(badArchive.archive.ok, false);
  assert.ok(badArchive.reasons.some((reason) => reason.includes('Archive hash')));
});

test('semantic project diff and three-way merge', async () => {
  const base = {
    targets: [
      {
        isStage: true,
        name: 'Stage',
        variables: { v1: ['score', 0] },
        lists: {},
        broadcasts: {},
        blocks: {},
        comments: {},
        costumes: [{ name: 'backdrop1', md5ext: 'a.svg' }],
        sounds: [],
        currentCostume: 0,
        tempo: 60,
      },
      {
        isStage: false,
        name: 'Cat',
        variables: {},
        lists: {},
        broadcasts: {},
        blocks: {
          b1: {
            id: 'b1',
            opcode: 'event_whenflagclicked',
            next: null,
            parent: null,
            inputs: {},
            fields: {},
            shadow: false,
            topLevel: true,
            x: 0,
            y: 0,
          },
        },
        comments: {},
        costumes: [{ name: 'costume1', md5ext: 'b.svg' }],
        sounds: [],
        x: 5,
        y: 6,
        visible: true,
      },
    ],
    extensions: [],
    monitors: [],
    meta: { semver: '3.0.0' },
  };
  const left = clone(base);
  left.targets[0].variables.v1[1] = 5;
  left.targets[0].lists.l1 = ['items', ['a']];
  left.targets[1].x = 10;
  left.targets[1].blocks.b2 = {
    id: 'b2',
    opcode: 'looks_show',
    next: null,
    parent: null,
    inputs: {},
    fields: {},
    shadow: false,
    topLevel: true,
    x: 0,
    y: 0,
  };
  const right = clone(base);
  right.targets[0].variables.v2 = ['lives', 3];
  right.targets[1].y = 20;
  right.targets[1].blocks.b3 = {
    id: 'b3',
    opcode: 'looks_hide',
    next: null,
    parent: null,
    inputs: {},
    fields: {},
    shadow: false,
    topLevel: true,
    x: 0,
    y: 0,
  };
  right.extensions = ['pen'];

  const same = await diffProjects(base, clone(base));
  assert.equal(same.equal, true);
  assert.equal(same.summary.length, 0);

  const diff = await diffProjects(left, right);
  assert.equal(diff.equal, false);
  const stageDiff = diff.targets.find((target) => target.name === 'Stage');
  const catDiff = diff.targets.find((target) => target.name === 'Cat');
  assert.ok(stageDiff);
  assert.ok(stageDiff.variables.changed.some((entry) => entry.name === 'score'));
  assert.ok(stageDiff.variables.added.includes('lives'));
  assert.ok(stageDiff.lists.removed.includes('items'));
  assert.ok(catDiff);
  assert.ok(catDiff.blocks.added.includes('b3'));
  assert.ok(catDiff.blocks.removed.includes('b2'));
  assert.ok(catDiff.properties.some((entry) => entry.key === 'x'));
  assert.deepEqual(diff.extensions, { added: ['pen'], removed: [] });
  assert.ok(diff.summary.length > 0);

  const layout = clone(base);
  layout.targets[1].blocks.b1.x = 99;
  layout.targets[1].x = 99;
  assert.equal((await diffProjects(base, layout)).equal, false);
  assert.equal((await diffProjects(base, layout, { ignoreLayout: true })).equal, true);

  const merged = await mergeProjects(base, left, right);
  assert.deepEqual(merged.conflicts, []);
  const mergedStage = merged.project.targets.find((target) => target.isStage);
  const mergedCat = merged.project.targets.find((target) => target.name === 'Cat');
  assert.equal(mergedStage.variables.v1[1], 5);
  assert.deepEqual(mergedStage.lists.l1, ['items', ['a']]);
  assert.deepEqual(mergedStage.variables.v2, ['lives', 3]);
  assert.equal(mergedCat.x, 10);
  assert.equal(mergedCat.y, 20);
  assert.ok(mergedCat.blocks.b1);
  assert.ok(mergedCat.blocks.b2);
  assert.ok(mergedCat.blocks.b3);
  assert.deepEqual(merged.project.extensions, ['pen']);
  assert.equal(merged.changed, true);

  const conflictLeft = clone(base);
  conflictLeft.targets[1].x = 10;
  const conflictRight = clone(base);
  conflictRight.targets[1].x = 20;
  const preferLeft = await mergeProjects(base, conflictLeft, conflictRight);
  assert.equal(preferLeft.project.targets[1].x, 10);
  assert.ok(
    preferLeft.conflicts.some((conflict) => conflict.path === 'targets[Cat].x' && conflict.resolved === 'left'),
  );
  const preferRight = await mergeProjects(base, conflictLeft, conflictRight, {
    prefer: 'right',
  });
  assert.equal(preferRight.project.targets[1].x, 20);
  assert.equal(preferRight.conflicts[0].resolved, 'right');
});

test('libraries, includes, hidden directories and include cycles', async () => {
  const library = [
    {
      path: 'src/lib.tfx',
      text: 'let sharedMessage = "hi";\n',
    },
    {
      path: 'test/library.test.tfx',
      text: 'test "ignored" {\n    expect 1 == 1;\n}\n',
    },
  ];
  const files = [
    { path: 'fx.yml', text: 'name: Demo\n' },
    {
      path: 'src/main.tfx',
      text: 'include "shared";\nlet msg = "";\nsprite "Cat" {\n    when greenFlag {\n        msg = sharedMessage;\n    }\n}\n',
    },
  ];

  const compiled = await compileProject(files, {
    libraries: { shared: library },
  });
  assert.ok(compiled.files.includes('src/main.tfx'));
  assert.ok(compiled.files.includes('.fx-libs/shared/src/lib.tfx'));
  assert.ok(!compiled.files.some((file) => file.includes('library.test.tfx')));
  assert.ok(compiled.project.targets.some((target) => target.name === 'Cat'));

  const withHidden = [...files, { path: '.hidden/secret.tfx', text: 'sprite "Hidden" { }\n' }];
  const hiddenCompiled = await compileProject(withHidden, {
    libraries: { shared: library },
  });
  assert.ok(!hiddenCompiled.files.some((file) => file.includes('.hidden')));
  assert.ok(!hiddenCompiled.project.targets.some((target) => target.name === 'Hidden'));

  const localLibrary = [
    {
      path: 'fx.yml',
      text: 'name: Demo\nfx:\n  libraries:\n    shared: lib\n',
    },
    {
      path: 'lib/lib.tfx',
      text: 'let sharedMessage = "hi";\n',
    },
    {
      path: 'src/main.tfx',
      text: 'include "shared";\nlet msg = "";\nsprite "Cat" {\n    when greenFlag {\n        msg = sharedMessage;\n    }\n}\n',
    },
  ];
  const localCompiled = await compileProject(localLibrary);
  assert.ok(localCompiled.files.includes('lib/lib.tfx'));
  assert.ok(localCompiled.project.targets.some((target) => target.name === 'Cat'));

  await assert.rejects(
    () => compileProject([{ path: 'src/main.tfx', text: 'include "nope";\n' }]),
    (error) => error.code === 'FX712' && /was not found/.test(error.message),
  );
  const checked = await checkProject([{ path: 'src/main.tfx', text: 'include "nope";\n' }]);
  assert.ok(checked.diagnostics.some((diagnostic) => diagnostic.code === 'FX712'));

  await assert.rejects(
    () =>
      compileProject([
        { path: 'src/a.tfx', text: 'include "b.tfx";\n' },
        { path: 'src/b.tfx', text: 'include "a.tfx";\n' },
      ]),
    (error) => error.code === 'FX712' && /cycle/i.test(error.message),
  );

  const missingLibrary = await checkProject([
    {
      path: 'fx.yml',
      text: 'name: Demo\nfx:\n  libraries:\n    shared: missing-dir\n',
    },
    { path: 'src/main.tfx', text: 'include "shared";\n' },
  ]);
  assert.ok(missingLibrary.diagnostics.some((diagnostic) => diagnostic.code === 'FX712'));
});
