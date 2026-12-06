import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { verifyPierreThemeBundle } from '../verify-pierre-theme-bundle.mjs';

function withAssets(testBody) {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-pierre-themes-'));
  const assets = join(root, 'assets');
  mkdirSync(assets);
  try {
    testBody(assets);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('rejects renderer assets containing only empty Pierre theme loader chunks', () => {
  withAssets((assets) => {
    writeFileSync(join(assets, 'entry.js'), 'const theme = "pierre-dark"; const other = "pierre-light";');
    writeFileSync(join(assets, 'theming-dark.js'), 'const theming = {}; export { theming as default };');
    writeFileSync(join(assets, 'theming-light.js'), 'const theming = {}; export { theming as default };');

    assert.throws(
      () => verifyPierreThemeBundle(assets),
      /missing Pierre theme payloads: pierre-dark, pierre-light/,
    );
  });
});

test('accepts renderer assets containing both complete Pierre theme payloads', () => {
  withAssets((assets) => {
    writeFileSync(
      join(assets, 'themes.js'),
      'JSON.parse(\'{"name":"pierre-dark","tokenColors":[]}\');'
      + 'JSON.parse(\'{"name":"pierre-light","tokenColors":[]}\');',
    );

    const result = verifyPierreThemeBundle(assets);
    assert.deepEqual(result.themes, ['pierre-dark', 'pierre-light']);
  });
});
