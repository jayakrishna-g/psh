// T3 Code's readableSyntaxTheme.test.ts, on node:test, plus the Shiki theme
// transform chat code blocks and diffs use here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import pierreLight from '@pierre/theme/pierre-light';

import {
  readableOnLightCode,
  readableSyntaxColor,
  withReadableLightSyntax,
} from '../src/renderer/src/lib/theme/readable-syntax.ts';

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(foreground: string, background: string): number {
  return (luminance(background) + 0.05) / (luminance(foreground) + 0.05);
}

// pierre-light's faintest syntax colours: yellow, cyan, orange, teal, green, pink.
const PIERRE_LIGHT_FAINT = ['#d5a910', '#08c0ef', '#d5901c', '#1ca1c7', '#199f43', '#d32a61'];
// Light code surfaces: the code background, added and deleted lines, and changed words on each.
const LIGHT_CODE_SURFACES = ['#fcfcfc', '#ecf9f4', '#fef0f0', '#ccecdf', '#f8d3d4'];

describe('readableOnLightCode', () => {
  it("brings pierre-light's faint colours to 4.5:1 on every light code surface", () => {
    for (const color of PIERRE_LIGHT_FAINT) {
      for (const surface of LIGHT_CODE_SURFACES) {
        assert.ok(contrast(readableOnLightCode(color), surface) >= 4.5, `${color} on ${surface}`);
      }
    }
  });

  it("keeps tokens that differed only in lightness apart, in pierre-light's order", () => {
    for (const [lighter, darker] of [
      ['#737373', '#636363'],
      ['#08c0ef', '#1ca1c7'],
      ['#009fff', '#1a85d4'],
    ] as const) {
      assert.ok(luminance(readableSyntaxColor(lighter)) > luminance(readableSyntaxColor(darker)) + 0.02);
    }
  });

  it('leaves colours that already read unchanged', () => {
    assert.equal(readableOnLightCode('#693acf'), '#693acf');
    assert.equal(readableOnLightCode('#0a0a0a'), '#0a0a0a');
  });

  it('keeps an alpha suffix and ignores non-hex values', () => {
    assert.match(readableOnLightCode('#d5a91080'), /80$/);
    assert.equal(readableOnLightCode('var(--x)'), 'var(--x)');
  });
});

describe('withReadableLightSyntax', () => {
  it("makes every pierre-light token colour read and leaves the workbench colours alone", () => {
    const theme = withReadableLightSyntax(pierreLight) as { tokenColors?: Array<{ settings?: { foreground?: string } }>; colors: unknown; name: string };
    for (const entry of theme.tokenColors ?? []) {
      const foreground = entry.settings?.foreground;
      if (typeof foreground === 'string' && /^#[0-9a-f]{6}$/i.test(foreground)) {
        assert.ok(contrast(foreground, '#f8d3d4') >= 4.4, `${foreground} reads on the darkest surface`);
      }
    }
    assert.deepEqual(theme.colors, (pierreLight as { colors: unknown }).colors);
    assert.equal(theme.name, (pierreLight as { name: string }).name);
  });
});
