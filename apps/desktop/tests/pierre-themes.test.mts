import assert from 'node:assert/strict';
import test from 'node:test';

import { getSharedHighlighter, resolveTheme } from '@pierre/diffs';
import {
  CAIRNLY_PIERRE_DARK_THEME,
  CAIRNLY_PIERRE_LIGHT_THEME,
} from '../src/renderer/src/features/git/lib/diff-rendering.ts';

for (const themeName of [CAIRNLY_PIERRE_DARK_THEME, CAIRNLY_PIERRE_LIGHT_THEME]) {
  test(`resolves the statically bundled ${themeName} theme`, async () => {
    const theme = await resolveTheme(themeName);

    assert.equal(theme.name, themeName);
    assert.ok(theme.settings.length > 0);
    assert.ok(theme.colors?.['editor.background']);

    const highlighter = await getSharedHighlighter({ themes: [themeName], langs: ['text'] });
    assert.equal(highlighter.getTheme(themeName).name, themeName);
  });
}
