#!/usr/bin/env node
/**
 * Build the browser test bundles with Rspack.
 *
 * `core.bundle.js` is the pure core plus the browser runtime for the page.
 * `worker.bundle.js` is the dedicated execution worker. Both bundle `dist/`
 * so the tests exercise the same code the package ships.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rspack } from '@rspack/core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browserDir = path.join(root, 'test', 'browser');
const dist = path.join(root, 'dist');

function run(config) {
  return new Promise((resolve, reject) => {
    const compiler = rspack(config);
    compiler.run((error, stats) => {
      if (error) {
        reject(error);
        return;
      }
      const info = stats?.toJson({ errors: true, warnings: true });
      if (!stats || stats.hasErrors()) {
        const messages = (info?.errors ?? []).map((item) => (typeof item === 'string' ? item : item.message));
        reject(new Error(messages.join('\n') || 'rspack build failed'));
        return;
      }
      compiler.close(() => resolve());
    });
  });
}

const common = {
  mode: 'development',
  devtool: false,
  experiments: { outputModule: true },
  module: {
    parser: {
      javascript: {
        importMeta: { url: false },
        url: false,
      },
    },
  },
  resolve: {
    extensions: ['.js', '.json'],
    conditionNames: ['browser', 'import', 'module', 'default'],
    alias: {
      '#fx-runtime': path.join(dist, 'runtime', 'web', 'index.js'),
    },
  },
  output: {
    module: true,
    chunkFormat: 'module',
    clean: false,
  },
};

await run({
  ...common,
  name: 'page',
  target: 'web',
  entry: { core: path.join(browserDir, 'core-entry.js') },
  output: {
    ...common.output,
    path: browserDir,
    filename: 'core.bundle.js',
    chunkFilename: '[name].bundle.js',
    publicPath: 'auto',
  },
});

await run({
  ...common,
  name: 'worker',
  target: 'webworker',
  entry: { worker: path.join(dist, 'runtime', 'web', 'worker.js') },
  output: {
    ...common.output,
    path: browserDir,
    filename: 'worker.bundle.js',
    chunkFilename: '[name].bundle.js',
    publicPath: 'auto',
  },
});

console.log(`browser bundles written to ${path.relative(root, browserDir)}`);
