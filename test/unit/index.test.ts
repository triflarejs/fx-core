import { expect, test } from 'rstack/test';

import { greet } from '../../src/index.ts';

test('greet names the caller', () => {
  expect(greet('world')).toBe('Hello, world!');
});
