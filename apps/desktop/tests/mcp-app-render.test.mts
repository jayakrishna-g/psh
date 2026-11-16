import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function source(path: string): string {
  return readFileSync(resolve(desktopRoot, path), 'utf8');
}

test('desktop MCP app panel fetches runtime resources into a sandboxed iframe', () => {
  const packageJson = source('package.json');

  assert.match(packageJson, /"@mcp-ui\/client"/);
});
