import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getContextIndicatorDetails,
} from '../src/renderer/src/features/chat/components/context-indicator.tsx';

test('context indicator hover details use exact token consumption copy', () => {
  const details = getContextIndicatorDetails(12000, 32000, undefined, 17600);

  assert.equal(details.shortLabel, '12k / 32k');
  assert.equal(details.exactLabel, '17,600 total tokens consumed');
  assert.equal(details.contextLabel, 'Active context: 12,000 / 32,000 tokens');
  assert.equal(details.percentLabel, '38% of context window used');
  assert.equal(
    details.ariaLabel,
    'Token consumption: 17,600 total tokens consumed; active context: 12,000 / 32,000 tokens (38% of context window used)',
  );
});

test('context indicator hover details support unknown context windows', () => {
  const details = getContextIndicatorDetails(950, null, null, 1200);

  assert.equal(details.shortLabel, '950');
  assert.equal(details.exactLabel, '1,200 total tokens consumed');
  assert.equal(details.contextLabel, 'Active context: 950 tokens');
  assert.equal(details.percentLabel, null);
  assert.equal(details.ariaLabel, 'Token consumption: 1,200 total tokens consumed; Active context: 950 tokens');
});

test('context indicator separates active context from missing cumulative total', () => {
  const details = getContextIndicatorDetails(2048, 32000);

  assert.equal(details.shortLabel, '2.0k / 32k');
  assert.equal(details.exactLabel, '0 total tokens consumed');
  assert.equal(details.contextLabel, 'Active context: 2,048 / 32,000 tokens');
  assert.equal(details.percentLabel, '6% of context window used');
  assert.equal(
    details.ariaLabel,
    'Token consumption: 0 total tokens consumed; active context: 2,048 / 32,000 tokens (6% of context window used)',
  );
});
