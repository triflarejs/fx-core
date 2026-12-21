// Configuration guide: https://rstack.rs/config

import { define } from 'rstack';

define.test({
  testEnvironment: 'node',
  include: ['test/**/*.test.js'],
});

define.lint(({ js, ts }) => [
  {
    ignores: ['dist/**', 'node_modules/**', 'vendor/**', 'test/fixtures/**', 'test/browser/*.bundle.js'],
  },
  js.configs.recommended,
  ts.configs.recommended,
  {
    rules: {
      // The VM, Packager and extension boundaries are untyped third-party
      // objects; `any` is deliberate where values cross that boundary.
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: { project: ['./tsconfig.json'] },
    },
  },
]);

define.fmt({
  printWidth: 120,
  singleQuote: true,
  // Semantic Release writes * lists which the formatter updates, ignore this file
  ignorePatterns: [
    'CHANGELOG.md',
    'dist/',
    'vendor/',
    'coverage/',
    'node_modules/',
    'src/product-data.ts',
    'src/feature-sources.ts',
    'src/builtin-catalog.ts',
    'package-lock.json',
    'test/fixtures/',
    'test/browser/*.bundle.js',
    'assets/',
  ],
});
