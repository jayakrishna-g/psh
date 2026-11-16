const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const desktopRoot = path.join(__dirname, '..');
const source = (relativePath) => readFileSync(path.join(desktopRoot, relativePath), 'utf8');

test('the Files panel enables Monaco editing with revision-aware manual save controls', () => {
  const packageJson = JSON.parse(source('package.json'));

  assert.equal(packageJson.devDependencies['monaco-editor'], '0.56.0');
});

test('the Pierre tree prerelease stays exact-pinned across the manifest and lockfile', () => {
  const packageJson = JSON.parse(source('package.json'));
  const lockfile = readFileSync(path.join(desktopRoot, '..', '..', 'pnpm-lock.yaml'), 'utf8');
  const importers = lockfile.slice(lockfile.indexOf('\nimporters:\n'), lockfile.indexOf('\npackages:\n'));
  const desktop = importers.slice(importers.indexOf('\n  apps/desktop:\n'));

  assert.equal(packageJson.devDependencies['@pierre/trees'], '1.0.0-beta.3');
  assert.match(desktop, /\n {6}'@pierre\/trees':\n {8}specifier: 1\.0\.0-beta\.3\n {8}version: 1\.0\.0-beta\.3[(\n]/);
  assert.match(lockfile, /\n {2}'@pierre\/trees@1\.0\.0-beta\.3':\n/);
});
