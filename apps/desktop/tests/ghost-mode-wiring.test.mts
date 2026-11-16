import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  restoreGhostModeWindowBounds,
} from '../src/shared/ghost-mode-types.ts';

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function source(path: string): string {
  return readFileSync(join(desktopRoot, path), 'utf8');
}

test('Ghost restores its final valid window bounds instead of centering every invocation', () => {
  const controller = source('src/main/app/ghost-mode.ts');

  const savedBounds = { x: -720, y: 80, width: 760, height: 500 };
  assert.deepEqual(
    restoreGhostModeWindowBounds(savedBounds, [
      { x: -1440, y: 0, width: 1440, height: 900 },
      { x: 0, y: 0, width: 1920, height: 1080 },
    ]),
    savedBounds,
  );
  assert.equal(
    restoreGhostModeWindowBounds(
      { x: 5000, y: 5000, width: 760, height: 500 },
      [{ x: 0, y: 0, width: 1920, height: 1080 }],
    ),
    null,
  );
  assert.equal(
    restoreGhostModeWindowBounds(
      { x: 1900, y: 100, width: 760, height: 500 },
      [{ x: 0, y: 0, width: 1920, height: 1080 }],
    ),
    null,
  );
});
