import assert from 'node:assert/strict';
import test from 'node:test';

import { simplifyAccessibilityNodes } from '../src/main/services/browser/accessibility-snapshot.ts';

/**
 * The snapshot is how the agent sees a page, and it is capped. Which nodes
 * survive the cap is therefore the whole game: a large page has thousands of
 * text nodes ahead of its first button, so filtering has to happen before the
 * cap or the caller never sees what it asked for.
 */

function axNode(role: string, name: string, backendDOMNodeId?: number) {
  return {
    role: { value: role },
    name: { value: name },
    ...(backendDOMNodeId !== undefined ? { backendDOMNodeId } : {}),
  };
}

test('a role filter keeps only that role', () => {
  const nodes = simplifyAccessibilityNodes({
    nodes: [
      axNode('StaticText', 'intro copy'),
      axNode('button', 'Sign in', 11),
      axNode('link', 'Help'),
      axNode('button', 'Cancel', 12),
    ],
  }, 100, 'button');

  assert.deepEqual(nodes, [
    { ref: '11', role: 'button', name: 'Sign in' },
    { ref: '12', role: 'button', name: 'Cancel' },
  ]);
});

test('the role filter is case-insensitive', () => {
  const nodes = simplifyAccessibilityNodes({
    nodes: [axNode('Button', 'Save', 5)],
  }, 100, 'bUTTon');

  assert.deepEqual(nodes.map((n) => n.name), ['Save']);
});

test('filtering happens before the cap, not after', () => {
  // 50 text nodes, then the only button. With a cap of 2 applied first, the
  // button would never appear — which is the bug this ordering prevents.
  const noise = Array.from({ length: 50 }, (_, i) => axNode('StaticText', `line ${i}`));
  const nodes = simplifyAccessibilityNodes({
    nodes: [...noise, axNode('button', 'Submit', 99)],
  }, 2, 'button');

  assert.deepEqual(nodes, [{ ref: '99', role: 'button', name: 'Submit' }]);
});

test('the cap still applies within the filtered set', () => {
  const buttons = Array.from({ length: 10 }, (_, i) => axNode('button', `b${i}`, i + 1));
  const nodes = simplifyAccessibilityNodes({ nodes: buttons }, 3, 'button');

  assert.equal(nodes.length, 3);
});

test('no filter returns every kind of node, as before', () => {
  const nodes = simplifyAccessibilityNodes({
    nodes: [axNode('StaticText', 'copy'), axNode('button', 'Go', 1)],
  }, 100);

  assert.deepEqual(nodes.map((n) => n.role), ['StaticText', 'button']);
});

test('a blank filter is treated as no filter rather than matching nothing', () => {
  const nodes = simplifyAccessibilityNodes({
    nodes: [axNode('StaticText', 'copy'), axNode('button', 'Go', 1)],
  }, 100, '   ');

  assert.equal(nodes.length, 2);
});
