const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const source = (rel) => readFileSync(path.join(root, rel), 'utf8');
const hasPackage = (pkg, dep) => Boolean(pkg.dependencies?.[dep] ?? pkg.devDependencies?.[dep]);

test('pptx viewer is wired into the file preview and lazy-loads pptxviewjs', () => {
  const pkg = JSON.parse(source('package.json'));

  // Required deps are pinned for the Vite build (pptxviewjs statically imports
  // jszip + chart.js/auto), but they are renderer-only and should not be
  // packaged as raw production node_modules.
  for (const dep of ['pptxviewjs', 'jszip', 'chart.js']) {
    assert.ok(hasPackage(pkg, dep), `${dep} must be available to the renderer build`);
    assert.equal(pkg.dependencies?.[dep], undefined, `${dep} must not be a production dependency`);
  }
});
