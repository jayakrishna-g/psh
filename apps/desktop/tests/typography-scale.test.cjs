const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const desktopRoot = path.join(__dirname, '..');
const rendererRoot = path.join(desktopRoot, 'src/renderer/src');

function rendererSources(directory = rendererRoot) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return rendererSources(entryPath);
    return /\.(?:css|ts|tsx)$/.test(entry.name) ? [entryPath] : [];
  });
}

test('renderer typography uses scale tokens instead of px-locked Tailwind sizes', () => {
  const offenders = rendererSources().flatMap((file) => {
    const content = readFileSync(file, 'utf8');
    return /text-\[[0-9.]+(?:px|rem|em)\]/.test(content)
      ? [path.relative(rendererRoot, file)]
      : [];
  });

  assert.deepEqual(offenders, []);
});
