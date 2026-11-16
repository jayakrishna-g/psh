import assert from 'node:assert/strict';
import test from 'node:test';

import { getStandardThemeColors, getThemeColorVariable } from '../src/renderer/src/lib/theme/palette.ts';
import { themeRoleVariables } from '../src/renderer/src/lib/theme/project.ts';

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
};

test("a theme whose borders are its surfaces' own colours still shows them", () => {
  // As many VS Code themes ship: pane borders the editor background itself.
  const colors = {
    ...getStandardThemeColors('dark'),
    canvas: '#1f1f1f',
    border: '#1f1f1f',
    sidebar: '#181818',
    sidebarBorder: '#181818',
    toolbar: '#1f1f1f',
    toolbarBorder: '#1f1f1f',
  };
  const shown = themeRoleVariables(colors);
  for (const [border, surface] of [['border', 'canvas'], ['sidebarBorder', 'sidebar'], ['toolbarBorder', 'toolbar']] as const) {
    const value = shown[getThemeColorVariable(border)]!;
    assert.ok(contrast(value, colors[surface]) >= 1.12, `${border} ${value} on ${colors[surface]}`);
  }
});

test('borders that already show are published as the theme has them', () => {
  for (const appearance of ['light', 'dark'] as const) {
    const colors = getStandardThemeColors(appearance);
    const shown = themeRoleVariables(colors);
    assert.equal(shown[getThemeColorVariable('border')], colors.border);
  }
});
