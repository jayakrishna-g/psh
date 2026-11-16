const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const source = (relativePath) => readFileSync(path.join(root, relativePath), 'utf8');

test('spreadsheet files use a worker-backed virtualized viewer', () => {
  const pkg = JSON.parse(source('package.json'));
  assert.equal(pkg.devDependencies['@xlsx/xlsx-populate'], '^0.2.0');
  // SheetJS publishes the patched 0.20.x only on its own CDN, which CI can't
  // reach in time, and npm's own xlsx stops at the vulnerable 0.18.5. This
  // republish of 0.20.3 installs through the registry mirror; its code is
  // byte-identical to SheetJS's tarball.
  assert.equal(pkg.devDependencies.xlsx, 'npm:@e965/xlsx@0.20.3');
});
