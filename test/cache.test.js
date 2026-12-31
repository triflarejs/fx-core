import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'rstack/test';
import {
  MemoryCompileCache,
  buildProject,
  compileProject,
  createProjectSession,
  loadProduct,
  setProduct,
} from '../dist/index.js';
import { createFileCompileCache } from '../dist/runtime/node/index.js';

const svgA = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>';
const svgB = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"></svg>';

const extensionSource = (greeting) => `
class Cap {
  getInfo() {
    return {
      id: "cap",
      name: "Cap",
      blocks: [{ opcode: "hello", blockType: "reporter", text: "hello" }],
    };
  }
  hello() { return "${greeting}"; }
}
Scratch.extensions.register(new Cap());
`;

function projectFiles({
  score = 0,
  catBody = 'score = score + 1;',
  dogBody = 'local = local + 1;',
  extension = extensionSource('hi'),
  asset = svgA,
  fx = 'fx:\n  partialSprites: true\n',
} = {}) {
  return [
    {
      path: 'fx.yml',
      text: [
        'name: Demo',
        'project:',
        '  width: 640',
        '  extensions:',
        '    - extensions/cap.js',
        fx.trimEnd(),
        '',
      ].join('\n'),
    },
    { path: 'extensions/cap.js', text: extension },
    { path: 'src/a.svg', text: asset },
    { path: 'src/b.svg', text: svgB },
    { path: 'src/main.tfx', text: `let score = ${score};\n// a stage note\n` },
    {
      path: 'src/cat.tfx',
      text: [
        '// Cat primary',
        'sprite "Cat" {',
        '  costumes: { idle: "a.svg" };',
        '  layer: 2;',
        '  let local = 0;',
        '  when greenFlag {',
        `    ${catBody}`,
        '    events.broadcast("hello");',
        '  }',
        '}',
        '',
      ].join('\n'),
    },
    {
      path: 'src/cat-extra.tfx',
      text: ['partial sprite "Cat" {', '  when greenFlag {', '    local = 5;', '  }', '}', ''].join('\n'),
    },
    {
      path: 'src/dog.tfx',
      text: [
        'sprite "Dog" {',
        '  costumes: { idle: "b.svg" };',
        '  layer: 1;',
        '  let local = 0;',
        '  when greenFlag {',
        `    ${dogBody}`,
        '  }',
        '}',
        '',
      ].join('\n'),
    },
    {
      path: 'src/extra.tfx',
      text: [
        'let message = "";',
        'sprite "Extra" {',
        '  when greenFlag {',
        '    message = cap.hello();',
        '  }',
        '}',
        '',
      ].join('\n'),
    },
  ];
}

function archiveBytes(result) {
  return Buffer.from(result.archive);
}

function assertSameBuild(left, right) {
  assert.deepEqual(left.project, right.project);
  assert.deepEqual(left.manifest, right.manifest);
  assert.deepEqual(left.sourceMap, right.sourceMap);
  assert.deepEqual(archiveBytes(left), archiveBytes(right));
}

test('compile timings cover each stage and do not change output', async () => {
  const files = projectFiles();
  const plain = await compileProject(files, { noCache: true });
  const timed = await compileProject(files, { noCache: true, timings: true });
  assert.deepEqual(timed.project, plain.project);
  assert.deepEqual(timed.sourceMap, plain.sourceMap);
  assert.ok(timed.timings);
  for (const stage of [
    'config',
    'sources',
    'extensions',
    'merge',
    'index',
    'declarations',
    'scripts',
    'mutations',
    'comments',
    'layout',
    'assemble',
  ]) {
    assert.ok(typeof timed.timings.stages[stage] === 'number', `missing timing stage ${stage}`);
  }
  assert.ok(timed.timings.targets.some((target) => target.name === 'stage'));
  assert.ok(timed.timings.targets.some((target) => target.name === 'sprite:Cat'));

  const built = await buildProject(files, { noCache: true, timings: true });
  assert.ok(built.timings.stages.pack >= 0);
  assert.ok(built.timings.stages.manifest >= 0);
  assert.equal(
    built.manifest.files.some((entry) => entry.path.includes('timings')),
    false,
  );
});

test('target IDs stay stable when an unrelated earlier file is added', async () => {
  const files = [
    { path: 'fx.yml', text: 'name: Demo\n' },
    { path: 'src/cat.tfx', text: 'let score = 0;\nsprite "Cat" {\n  when greenFlag { score = score + 1; }\n}\n' },
    { path: 'src/dog.tfx', text: 'sprite "Dog" {\n  let local = 0;\n  when greenFlag { local = local + 1; }\n}\n' },
  ];
  const before = await compileProject(files, { noCache: true });
  const added = [...files, { path: 'src/aaa.tfx', text: 'let unused = 1;\n' }];
  const after = await compileProject(added, { noCache: true });
  const catBefore = before.project.targets.find((target) => target.name === 'Cat');
  const catAfter = after.project.targets.find((target) => target.name === 'Cat');
  assert.deepEqual(catAfter, catBefore);
  assert.deepEqual(Object.keys(catAfter.blocks), Object.keys(catBefore.blocks));
  assert.deepEqual(Object.keys(catAfter.variables), Object.keys(catBefore.variables));
});

test('clean, cold-cache and warm-cache builds match byte for byte', async () => {
  const files = projectFiles();
  const clean = await buildProject(files, { noCache: true });
  const cache = new MemoryCompileCache();
  const cold = await buildProject(files, { cache });
  const warm = await buildProject(files, { cache });
  assert.equal(cold.cache.targetMisses, 4);
  assert.equal(cold.cache.targetHits, 0);
  assert.equal(warm.cache.targetMisses, 0);
  assert.equal(warm.cache.targetHits, 4);
  assert.equal(warm.cache.fileHits, 5);
  assertSameBuild(clean, cold);
  assertSameBuild(clean, warm);
});

test('memory cache reuses only targets affected by dependency changes', async () => {
  const files = projectFiles();
  const cache = new MemoryCompileCache();
  const first = await compileProject(files, { cache });
  assert.equal(first.cache.targetMisses, 4);

  const scoreChanged = files.map((file) =>
    file.path === 'src/main.tfx' ? { ...file, text: 'let score = 7;\n// a stage note\n' } : file,
  );
  const globalChange = await compileProject(scoreChanged, { cache });
  assert.deepEqual(globalChange.cache.recompiledTargets, ['stage', 'sprite:Cat']);
  assert.deepEqual(globalChange.cache.reusedTargets, ['sprite:Dog', 'sprite:Extra']);
  assert.equal(globalChange.cache.recompileReasons['sprite:Cat'], 'global:var:score');

  const unusedAdded = [...scoreChanged, { path: 'src/aaa.tfx', text: 'let unused = 1;\n' }];
  const unusedChange = await compileProject(unusedAdded, { cache });
  assert.deepEqual(unusedChange.cache.recompiledTargets, ['stage']);
  assert.deepEqual(unusedChange.cache.reusedTargets, ['sprite:Cat', 'sprite:Dog', 'sprite:Extra']);
  const cleanUnused = await compileProject(unusedAdded, { noCache: true });
  assert.deepEqual(unusedChange.project, cleanUnused.project);

  const assetChanged = unusedAdded.map((file) => (file.path === 'src/a.svg' ? { ...file, text: svgB } : file));
  const assetResult = await compileProject(assetChanged, { cache });
  assert.deepEqual(assetResult.cache.recompiledTargets, ['sprite:Cat']);
  assert.deepEqual(assetResult.cache.reusedTargets, ['stage', 'sprite:Dog', 'sprite:Extra']);
  assert.equal(assetResult.cache.recompileReasons['sprite:Cat'], 'asset:a.svg');

  const extensionChanged = assetChanged.map((file) =>
    file.path === 'extensions/cap.js' ? { ...file, text: extensionSource('hello') } : file,
  );
  const extensionResult = await compileProject(extensionChanged, { cache });
  assert.deepEqual(extensionResult.cache.recompiledTargets, ['sprite:Extra']);
  assert.deepEqual(extensionResult.cache.reusedTargets, ['stage', 'sprite:Cat', 'sprite:Dog']);
  assert.equal(extensionResult.cache.recompileReasons['sprite:Extra'], 'extension:cap');

  // The unrelated Dog target is untouched by a partial Cat fragment change.
  const fragmentChanged = extensionChanged.map((file) =>
    file.path === 'src/cat-extra.tfx'
      ? { ...file, text: 'partial sprite "Cat" {\n  when greenFlag {\n    local = 9;\n  }\n}\n' }
      : file,
  );
  const fragmentResult = await compileProject(fragmentChanged, { cache });
  assert.deepEqual(fragmentResult.cache.recompiledTargets, ['sprite:Cat']);
  assert.deepEqual(fragmentResult.cache.reusedTargets, ['stage', 'sprite:Dog', 'sprite:Extra']);

  const cleanFinal = await compileProject(fragmentChanged, { noCache: true });
  assert.deepEqual(fragmentResult.project, cleanFinal.project);
  assert.deepEqual(fragmentResult.sourceMap, cleanFinal.sourceMap);
});

test('config and Fx version changes invalidate file and target caches', async () => {
  const files = projectFiles();
  const cache = new MemoryCompileCache();
  await compileProject(files, { cache });

  const configChanged = files.map((file) =>
    file.path === 'fx.yml' ? { ...file, text: file.text.replace('width: 640', 'width: 800') } : file,
  );
  const afterConfig = await compileProject(configChanged, { cache });
  assert.equal(afterConfig.cache.targetHits, 0);
  assert.equal(afterConfig.cache.targetMisses, 4);
  assert.equal(afterConfig.cache.fileHits, 0);
  assert.equal(afterConfig.cache.fileMisses, 5);

  const original = loadProduct();
  try {
    setProduct({ ...original, version: `${original.version}-cache-test` });
    const afterVersion = await compileProject(configChanged, { cache });
    assert.equal(afterVersion.cache.targetHits, 0);
    assert.equal(afterVersion.cache.targetMisses, 4);
    assert.equal(afterVersion.cache.fileHits, 0);
  } finally {
    setProduct(null);
  }
  assert.equal(loadProduct().version, original.version);
});

test('project sessions keep the artifact cache across source updates', async () => {
  const files = projectFiles();
  const session = createProjectSession(files);
  const first = await session.compile();
  assert.equal(first.cache.targetMisses, 4);
  const updated = files.map((file) =>
    file.path === 'src/cat.tfx'
      ? { ...file, text: file.text.replace('score = score + 1;', 'score = score + 3;') }
      : file,
  );
  session.update([updated.find((file) => file.path === 'src/cat.tfx')]);
  const second = await session.compile();
  assert.deepEqual(second.cache.recompiledTargets, ['sprite:Cat']);
  assert.deepEqual(second.cache.reusedTargets, ['stage', 'sprite:Dog', 'sprite:Extra']);
  assert.ok(session.stats.targetHits >= 3);
  assert.ok(session.stats.targetMisses >= 5);
  const clean = await compileProject(updated, { noCache: true });
  assert.deepEqual(second.project, clean.project);
  session.invalidate();
  const third = await session.compile();
  assert.deepEqual(third.cache.recompiledTargets, ['stage', 'sprite:Cat', 'sprite:Dog', 'sprite:Extra']);
});

test('disk cache builds match clean builds and support corrupt entry recovery', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fx-liquid-cache-'));
  try {
    const files = projectFiles();
    const store = createFileCompileCache(root);
    const clean = await buildProject(files, { noCache: true });
    const cold = await buildProject(files, { cache: store });
    const warm = await buildProject(files, { cache: store });
    assert.equal(cold.cache.targetMisses, 4);
    assert.equal(warm.cache.targetHits, 4);
    assertSameBuild(clean, cold);
    assertSameBuild(clean, warm);

    const versionDir = path.join(root, '.fx-cache', 'v1');
    const entries = await fs.readdir(versionDir);
    assert.ok(entries.includes('manifest.json'));
    assert.ok(entries.some((name) => name.startsWith('target-')));
    assert.ok(entries.some((name) => name.startsWith('asset-')));

    // A corrupt per-file AST record only reparses that file; targets still hit.
    const fileEntry = entries.find((name) => name.startsWith('file-'));
    await fs.writeFile(path.join(versionDir, fileEntry), '{not json');
    const fileRecovered = await buildProject(files, { cache: store });
    assert.ok(fileRecovered.cache.fileMisses >= 1);
    assert.equal(fileRecovered.cache.targetHits, 4);
    assertSameBuild(clean, fileRecovered);

    // Corrupt one target entry and one asset blob. The build must rebuild them.
    const targetName = entries.find((name) => name.startsWith('target-'));
    const assetName = entries.find((name) => name.startsWith('asset-'));
    await fs.writeFile(path.join(versionDir, targetName), '{not json');
    await fs.writeFile(path.join(versionDir, assetName), '{"format":1,"key":"wrong"}');
    const recovered = await buildProject(files, { cache: store });
    assert.ok(recovered.cache.targetMisses >= 1);
    assertSameBuild(clean, recovered);

    // A corrupt root manifest resets only the version folder on the next build.
    await fs.writeFile(path.join(versionDir, 'manifest.json'), '{bad');
    const resetStore = createFileCompileCache(root);
    const reset = await buildProject(files, { cache: resetStore });
    assert.equal(reset.cache.targetMisses, 4);
    assertSameBuild(clean, reset);

    // A valid JSON envelope with a bad checksum is also a miss.
    const currentEntries = await fs.readdir(versionDir);
    const currentTarget = currentEntries.find((name) => name.startsWith('target-'));
    const envelope = JSON.parse(await fs.readFile(path.join(versionDir, currentTarget), 'utf8'));
    envelope.sha256 = '0'.repeat(64);
    await fs.writeFile(path.join(versionDir, currentTarget), JSON.stringify(envelope));
    const checksum = await buildProject(files, { cache: resetStore });
    assert.ok(checksum.cache.targetMisses >= 1);
    assertSameBuild(clean, checksum);

    // Pruning removes old target entries after a source change.
    const oldTargets = (await fs.readdir(versionDir)).filter((name) => name.startsWith('target-'));
    const changed = files.map((file) =>
      file.path === 'src/dog.tfx'
        ? { ...file, text: file.text.replace('local = local + 1;', 'local = local + 5;') }
        : file,
    );
    const changedClean = await buildProject(changed, { noCache: true });
    const changedWarm = await buildProject(changed, { cache: resetStore });
    assertSameBuild(changedClean, changedWarm);
    const newTargets = (await fs.readdir(versionDir)).filter((name) => name.startsWith('target-'));
    assert.equal(newTargets.filter((name) => !oldTargets.includes(name)).length, 1);
    assert.equal(oldTargets.filter((name) => !newTargets.includes(name)).length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('cache corruption and store failures never fail a build', async () => {
  const files = projectFiles();
  const clean = await compileProject(files, { noCache: true });

  const garbage = {
    gets: 0,
    sets: 0,
    deletes: 0,
    async get() {
      this.gets += 1;
      return 'not json';
    },
    async set() {
      this.sets += 1;
    },
    async delete() {
      this.deletes += 1;
    },
  };
  const recovered = await compileProject(files, { cache: garbage });
  assert.ok(garbage.deletes > 0);
  assert.ok(garbage.sets > 0);
  assert.deepEqual(recovered.project, clean.project);

  const failing = {
    async get() {
      throw new Error('read failed');
    },
    async set() {
      throw new Error('write failed');
    },
    async delete() {
      throw new Error('delete failed');
    },
  };
  const uncached = await compileProject(files, { cache: failing });
  assert.ok(uncached.cache.cacheErrors > 0);
  assert.deepEqual(uncached.project, clean.project);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fx-liquid-cache-bad-'));
  try {
    await fs.writeFile(path.join(root, '.fx-cache'), 'this is a file, not a cache folder');
    const store = createFileCompileCache(root);
    const built = await buildProject(files, { cache: store });
    assert.ok(built.cache.cacheErrors > 0);
    assertSameBuild(await buildProject(files, { noCache: true }), built);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('noCache bypasses all cache calls and matches cached output', async () => {
  const files = projectFiles();
  const calls = { get: 0, set: 0, delete: 0, prune: 0 };
  const store = {
    async get() {
      calls.get += 1;
      return null;
    },
    async set() {
      calls.set += 1;
    },
    async delete() {
      calls.delete += 1;
    },
    async prune() {
      calls.prune += 1;
    },
  };
  const clean = await buildProject(files, { noCache: true });
  const skipped = await buildProject(files, { cache: store, noCache: true });
  assert.deepEqual(calls, { get: 0, set: 0, delete: 0, prune: 0 });
  assert.equal(skipped.cache.enabled, false);
  assert.equal(skipped.cache.targetHits, 0);
  assert.equal(skipped.cache.targetMisses, 0);
  assertSameBuild(clean, skipped);
});
