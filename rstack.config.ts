// Configuration guide: https://rstack.rs/config

import { define } from 'rstack';

define.test({
  testEnvironment: 'node',
  include: ['test/**/*.test.ts'],
});

define.lint(({ js, ts }) => [js.configs.recommended, ts.configs.recommendedTypeChecked]);

define.fmt({
  printWidth: 120,
  singleQuote: true,
  // Semantic Release writes * lists which the formatter updates, ignore this file
  ignorePatterns: ['CHANGELOG.md'],
});
