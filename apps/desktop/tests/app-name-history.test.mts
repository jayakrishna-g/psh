import assert from 'node:assert/strict';
import test from 'node:test';
import { earlierAppNames } from '../src/main/app/app-name-history.ts';

test('each variant knows its earlier names, newest first', () => {
  assert.deepEqual(earlierAppNames('psh'), ['Cairnly']);
  assert.deepEqual(earlierAppNames('psh Dev'), ['Cairnly Dev']);
  assert.deepEqual(earlierAppNames('pshBeta'), ['CairnlyBeta']);
  assert.deepEqual(earlierAppNames('psh Nightly'), ['Cairnly Nightly']);
});
