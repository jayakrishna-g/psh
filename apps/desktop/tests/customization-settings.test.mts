import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

test('Customize Space picks a theme, and its color is its identity', () => {
  const sidebarStrings = JSON.parse(source('../../../packages/localization/renderer/en/sidebar.json')) as Record<string, string>;
  assert.equal(sidebarStrings.space_color_0, undefined);
});
