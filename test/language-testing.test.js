import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'rstack/test';
import {
  buildProject,
  checkProject,
  compileProject,
  formatSource,
  parse,
  test as runProjectTests,
} from '../dist/index.js';

const config = { path: 'fx.yml', text: 'name: Demo\n' };

const project = [
  config,
  {
    path: 'src/main.tfx',
    text: `
let defaulted = "";
let kept = "";
let zeroKept = "";
let stringZeroKept = "";
let sideHits = 0;
let choice = "";
let cleaned = "";
let stopped = "";
sprite "Cat" {
    function bump() {
        sideHits = sideHits + 1;
        return "right";
    }
    function side() {
        sideHits = sideHits + 1;
        return "left";
    }
    function cleanupName() {
        cleaned = operators.join(cleaned, "C");
    }
    function choose(x) {
        defer { cleaned = operators.join(cleaned, "D1"); }
        defer { cleaned = operators.join(cleaned, "D2"); }
        match x {
            case "a", "b" { return "AB"; }
            case 1, 2 { return "12"; }
            case 2 { return "late"; }
            else { return "E"; }
        }
    }
    when greenFlag {
        cleaned = "";
        defaulted = "" ?? "fallback";
        kept = "keep" ?? "fallback";
        zeroKept = 0 ?? 9;
        stringZeroKept = "0" ?? 9;
        sideHits = 0;
        choice = side() ?? bump();
        choice = choose("a");
        cleaned = operators.join(cleaned, "|");
        choice = choose("z") ?? "x";
    }
}
`,
  },
];

test('defaults, match and defer run in projects and tests', async () => {
  const report = await runProjectTests(
    [
      ...project,
      {
        path: 'test/language.test.tfx',
        text: `
test "project language features" {
    start();
    step(2);
    expect state.variable("defaulted") == "fallback";
    expect state.variable("kept") == "keep";
    expect state.variable("zeroKept") == 0;
    expect state.variable("stringZeroKept") == 0;
    expect state.variable("sideHits") == 2;
    expect state.variable("choice") == "E";
    expect state.variable("cleaned") == "D2D1|D2D1";
}
test "test language features" {
    let log = "";
    function withCleanup() {
        defer { log = log + "B"; }
        defer { log = log + "A"; }
        return "v";
    }
    expect withCleanup() == "v";
    expect log == "AB";
    let value = "" ?? "d";
    let kept = "0" ?? "d";
    expect value == "d";
    expect kept == "0";
    let hits = 0;
    function bump() { hits += 1; return "R"; }
    expect ("keep" ?? bump()) == "keep";
    expect hits == 1;
    match 2 {
        case 1, 2 { log = log + "M"; }
        case 2 { log = log + "L"; }
        else { log = log + "E"; }
    }
    expect log == "ABM";
}
test "test body cleanup" {
    defer { run.print("cleanup"); }
    expect true;
}
`,
      },
    ],
    { timeout: 5000 },
  );
  assert.equal(report.ok, true, JSON.stringify(report.tests, null, 2));
  assert.deepEqual(report.tests.find((item) => item.name === 'test body cleanup').prints, ['cleanup']);

  const errors = {
    nestedDefer: 'sprite "Cat" {\n    when greenFlag {\n        if true { defer { motion.moveSteps(1); } }\n    }\n}\n',
    cleanupReturn:
      'sprite "Cat" {\n    function f() {\n        defer { return; }\n    }\n    when greenFlag { f(); }\n}\n',
    cleanupStop: 'sprite "Cat" {\n    when greenFlag {\n        defer { control.stop(); }\n    }\n}\n',
    cleanupDefer: 'sprite "Cat" {\n    when greenFlag {\n        defer { defer { motion.moveSteps(1); } }\n    }\n}\n',
    nonConstantLabel:
      'sprite "Cat" {\n    when greenFlag {\n        match 1 { case motion.xPosition() { motion.moveSteps(1); } }\n    }\n}\n',
    emptyMatch: 'sprite "Cat" {\n    when greenFlag {\n        match 1 { }\n    }\n}\n',
    fakeInProject: 'sprite "Cat" {\n    when greenFlag {\n        fake Cat.cleanup();\n    }\n}\n',
  };
  for (const [name, text] of Object.entries(errors)) {
    await assert.rejects(
      () => compileProject([config, { path: 'src/main.tfx', text }]),
      name === 'fakeInProject' ? /fake is only valid in test files/ : /./,
      name,
    );
  }
});

test('defer cleanup does not run on forced stop and is documented', async () => {
  const report = await runProjectTests(
    [
      config,
      {
        path: 'src/main.tfx',
        text: `
let stopped = "";
sprite "Cat" {
    when greenFlag {
        defer { stopped = "ran"; }
        control.stop();
    }
}
`,
      },
      {
        path: 'test/stopped.test.tfx',
        text: `
test "forced stop skips cleanup" {
    start();
    step(2);
    expect state.variable("stopped") == "";
}
`,
      },
    ],
    { timeout: 5000 },
  );
  assert.equal(report.ok, true, JSON.stringify(report.tests, null, 2));

  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('Forced-stop limit'));
  assert.ok(readme.includes('control.stop()'));
  assert.ok(readme.includes('green flag restart'));
});

test('fakes replace test and project calls and record call logs', async () => {
  const fakeProject = [
    config,
    {
      path: 'src/main.tfx',
      text: `
let answer = "";
let log = "";
let out = "";
sprite "Cat" {
    function greet(name) {
        log = operators.join(log, "real");
        return operators.join("Hi ", name);
    }
    function cleanup() { log = operators.join(log, "C"); }
    function choose(x) { return "real"; }
    when greenFlag {
        answer = choose(1);
        answer = operators.join(answer, greet("X"));
        cleanup();
    }
}
`,
    },
  ];
  const report = await runProjectTests(
    [
      ...fakeProject,
      {
        path: 'test/fakes.test.tfx',
        text: `
fake Cat.greet(name) returns "Hi " + name;
fake Cat.cleanup();
function installChooseFake() {
    fake Cat.choose(x) returns "fake";
}
test "project procedure fakes" {
    expect Cat.greet("Ada") == "Hi Ada";
    cleanup();
    start();
    step(2);
    expect state.variable("answer") == "realHi X";
    expect state.variable("log") == "";
    expect state.callCount("Cat.cleanup") == 2;
    expect state.calls("Cat.cleanup")[1].length == 0;
    expect state.callCount("Cat.greet") == 2;
    expect state.calls("Cat.greet")[1][0] == "X";
    reset();
    expect state.callCount("Cat.cleanup") == 0;
    expect state.callCount("Cat.greet") == 0;
    expect Cat.greet("Bob") == "Hi Bob";
    expect state.calls("Cat.greet")[0][0] == "Bob";
}
test "fake in shared function" {
    installChooseFake();
    expect Cat.choose(1) == "fake";
    start();
    step(2);
    expect state.variable("answer") == "fakeHi X";
    expect state.callCount("Cat.choose") == 2;
    expect state.callCount("Cat.greet") == 1;
}
`,
      },
    ],
    { timeout: 5000 },
  );
  assert.equal(report.ok, true, JSON.stringify(report.tests, null, 2));
});

test('catalog fakes work in project scripts without breaking real returning procedures', async () => {
  const report = await runProjectTests(
    [
      config,
      {
        path: 'src/main.tfx',
        text: `
let out = "";
let answer = "";
sprite "Cat" {
    function unused() {}
    function choose(x) { return "real"; }
    when greenFlag {
        out = operators.join("a", "b");
        answer = choose(1);
    }
}
`,
      },
      {
        path: 'test/catalog.test.tfx',
        text: `
fake Cat.operators.join(a, b) returns "[" + a + b + "]";
test "catalog fake" {
    expect Cat.operators.join("x", "y") == "[xy]";
    start();
    step(2);
    expect state.variable("out") == "[ab]";
    expect state.variable("answer") == "real";
    expect state.callCount("Cat.operators.join") == 2;
    expect state.calls("Cat.operators.join")[1][0] == "a";
    expect state.calls("Cat.operators.join")[1][1] == "b";
}
`,
      },
    ],
    { timeout: 5000 },
  );
  assert.equal(report.ok, true, JSON.stringify(report.tests, null, 2));
});

test('fake declaration errors are reported clearly', async () => {
  const base = [
    config,
    {
      path: 'src/main.tfx',
      text: 'sprite "Cat" {\n    function greet(name) { return name; }\n    when greenFlag { }\n}\n',
    },
  ];
  const cases = [
    ['duplicate', 'fake Cat.greet(name) returns name;\nfake Cat.greet(name) returns name;\n', /already declared/],
    ['unknown', 'fake Cat.nope();\n', /Cannot fake unknown block/],
    ['arity', 'fake Cat.greet();\n', /expects 1/],
    ['helper', 'function helper() { return 1; }\nfake helper() returns 2;\n', /Cannot fake test helper/],
    ['state', 'fake state.calls();\n', /Cannot fake test-only helper/],
    [
      'body',
      'fake Cat.greet(name) returns name;\nCat.greet("a") { expect true; }\n',
      /cannot take a body or else branch/,
    ],
  ];
  const tests = cases
    .filter(([name]) => name !== 'helper')
    .map(([name, declaration]) => `test "${name}" {\n    ${declaration.replace(/\n/g, '\n    ')}\n}`)
    .join('\n');
  const helperTest = 'test "helper" {\n    fake helper() returns 2;\n}\n';
  const report = await runProjectTests(
    [...base, { path: 'test/errors.test.tfx', text: 'function helper() { return 1; }\n' + tests + '\n' + helperTest }],
    { timeout: 5000 },
  );
  for (const [name, , pattern] of cases) {
    const outcome = report.tests.find((item) => item.name === name);
    assert.ok(outcome, name);
    assert.equal(outcome.status, 'failed', name);
    assert.match(outcome.error.message, pattern, name);
  }
  const unknownCalls = await runProjectTests(
    [...base, { path: 'test/unknown.test.tfx', text: 'test "calls" { expect state.calls("Cat.nope")[0][0] == 1; }\n' }],
    { timeout: 5000 },
  );
  assert.equal(unknownCalls.tests[0].status, 'failed');
  assert.match(unknownCalls.tests[0].error.message, /No fake named/);
});

test('generators are deterministic, replayable and report failure inputs', async () => {
  const generateProject = [config, { path: 'src/main.tfx', text: 'sprite "Cat" {\n    when greenFlag { }\n}\n' }];
  const report = await runProjectTests(
    [
      ...generateProject,
      {
        path: 'test/generate.test.tfx',
        text: `
test "first" with seed 91 {
    let a = generate.integer(1, 100);
    let b = generate.string(2, 4);
    let c = generate.number(0, 1);
    let d = generate.boolean();
    let e = generate.pick(["x", "y", "z"]);
    expect false;
}
test "second" with seed 91 {
    let a = generate.integer(1, 100);
    let b = generate.string(2, 4);
    let c = generate.number(0, 1);
    let d = generate.boolean();
    let e = generate.pick(["x", "y", "z"]);
    expect false;
}
test "capped" with seed 5 {
    let i = 0;
    while i < 25 {
        let value = generate.integer(1, 5);
        i += 1;
    }
    expect false;
}
test "default seed" {
    let value = generate.integer(1, 10);
    expect value >= 1 && value <= 10;
}
test "negative seed" with seed -5 {
    expect false;
}
`,
      },
    ],
    { timeout: 5000, seed: 77 },
  );
  assert.equal(report.generatorVersion, 'mulberry32-v1');
  const [first, second, capped, defaulted, negative] = report.tests;
  assert.equal(first.status, 'failed');
  assert.equal(first.seed, 91);
  assert.equal(first.generatedCount, 5);
  assert.equal(first.generated.length, 5);
  assert.deepEqual(second.generated, first.generated);
  assert.equal(capped.generated.length, 20);
  assert.equal(capped.generatedCount, 25);
  assert.equal(defaulted.status, 'passed');
  assert.equal(defaulted.seed, 77);
  assert.equal(negative.seed, -5);
  assert.equal(negative.generatedCount, 0);

  const invalid = await runProjectTests(
    [
      ...generateProject,
      {
        path: 'test/bad-generate.test.tfx',
        text: `
test "range" { let x = generate.integer(5, 1); }
test "pick" { let x = generate.pick([]); }
test "string cap" { let x = generate.string(0, 2000); }
test "unknown" { let x = generate.missing(); }
`,
      },
    ],
    { timeout: 5000 },
  );
  assert.match(invalid.tests[0].error.message, /min <= max/);
  assert.match(invalid.tests[1].error.message, /non-empty array/);
  assert.match(invalid.tests[2].error.message, /1024/);
  assert.match(invalid.tests[3].error.message, /Unknown generator/);
});

test('formatting, precedence and unchanged output for old syntax', async () => {
  const ast = parse('let x = a or b ?? c and d;\n', 'precedence.tfx');
  const init = ast.topItems[0].init;
  assert.equal(init.op, 'or');
  assert.equal(init.left.name, 'a');
  assert.equal(init.right.op, '??');
  assert.equal(init.right.left.name, 'b');
  assert.equal(init.right.right.op, 'and');

  const source = `test "format" with seed 42 {
    fake Cat.greet(name) returns "Hi " + name;
    defer {
        run.print("x");
    }
    match value {
        case 1, -2 {
            answer = value ?? "fallback";
        }
        else {
            answer = 0;
        }
    }
}
`;
  assert.equal(formatSource(source), source);
  assert.equal(formatSource(formatSource(source)), source);

  const oldSource = 'sprite "Cat" {\n    let score = 0;\n    when greenFlag {\n        score = score + 1;\n    }\n}\n';
  const compiled = await compileProject([config, { path: 'src/main.tfx', text: oldSource }]);
  const sprite = compiled.project.targets.find((target) => target.name === 'Cat');
  const variableNames = Object.values(sprite.variables).map((entry) => entry[0]);
  assert.deepEqual(variableNames, ['score']);
  assert.ok(!Object.values(sprite.blocks).some((block) => String(block.opcode).includes('__fx')));
  assert.ok((await buildProject([config, { path: 'src/main.tfx', text: oldSource }])).archive.length > 0);
  assert.equal((await checkProject([config, { path: 'src/main.tfx', text: oldSource }])).ok, true);
});
