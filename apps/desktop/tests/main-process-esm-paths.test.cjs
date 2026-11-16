const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join, relative } = require('node:path');
const test = require('node:test');

const desktopRoot = join(__dirname, '..');
const mainSourceRoot = join(desktopRoot, 'src', 'main');

test('Electron main-process source does not rely on CommonJS __dirname', () => {
  const offenders = typescriptFiles(mainSourceRoot).filter((file) =>
    /\b__dirname\b/.test(readFileSync(file, 'utf8')),
  );

  assert.deepEqual(
    offenders.map((file) => relative(desktopRoot, file)),
    [],
    'Electron main is bundled as ESM; resolve paths with import.meta.url or app.getAppPath()',
  );
});

function typescriptFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return typescriptFiles(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  });
}
