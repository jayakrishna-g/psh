import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const rendererRoot = fileURLToPath(new URL('../src/renderer/src', import.meta.url));
const rawPaletteUtility = /(?:bg|text|border|fill)-(?:red|blue|green|amber|yellow|orange|violet|purple|pink|indigo|cyan|teal|emerald|lime|rose|sky|slate|gray|zinc|neutral|stone)-\d+/g;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return ['.ts', '.tsx'].includes(extname(entry.name)) ? [path] : [];
  });
}

test('renderer UI uses semantic theme and status color utilities', () => {
  const violations = sourceFiles(rendererRoot).flatMap((path) => {
    const matches = readFileSync(path, 'utf8').match(rawPaletteUtility) ?? [];
    return matches.map((match) => `${relative(rendererRoot, path)}: ${match}`);
  });

  assert.deepEqual(violations, []);
});
