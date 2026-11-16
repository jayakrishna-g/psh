const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');

/**
 * The slash/@ picker used to be hidden behind the sidebar.
 *
 * Lexical appends its typeahead anchor to `document.body` with
 * `position: absolute` and no z-index. When the composer is narrower than the
 * menu, Lexical pulls the menu left so its right edge meets the composer's
 * right edge — which reaches under the sidebar, and the sidebar is
 * `fixed ... z-10`, so it painted over the menu. The menu was cut off at the
 * sidebar's edge with nothing to say why.
 *
 * Two things have to hold, and only together:
 *   - the menu carries a z-index above the sidebar's, and
 *   - the menu is POSITIONED, because z-index does nothing on an unpositioned
 *     element. The menu's `transform` is not positioning. `z-50` on its own
 *     left it exactly as hidden — verified in a browser before the fix.
 */

const desktopRoot = resolve(__dirname, '..');

function source(path) {
  return readFileSync(resolve(desktopRoot, path), 'utf8');
}

const PICKER = 'src/renderer/src/features/chat/composer/plugins/TriggerPickerPlugin.tsx';
const SIDEBAR = 'src/renderer/src/ui/sidebar.tsx';

/** The className of the picker's popover surface. */
function pickerClassName() {
  // Keyed on the picker's own width (w-md, 28rem), not on the fix itself, so a reverted fix
  // fails these assertions rather than failing to find the element. The
  // surface itself is the shared menu panel (MENU_SURFACE_CLASS).
  const match = /cn\(MENU_SURFACE_CLASS, '([^']*w-md[^']*)'\)/.exec(source(PICKER));
  assert.ok(match, 'could not find the picker popover className');
  return match[1];
}

/** The z-index Tailwind class number on the app's fixed desktop sidebar. */
function sidebarZIndex() {
  const line = source(SIDEBAR)
    .split('\n')
    .find((l) => l.includes('fixed top-(--window-content-top'));
  assert.ok(line, 'could not find the fixed sidebar container class list');
  const match = /\bz-(\d+)\b/.exec(line);
  assert.ok(match, 'the fixed sidebar is expected to declare a z-index');
  return Number(match[1]);
}

function zIndexOf(className, what) {
  const match = /\bz-(\d+)\b/.exec(className);
  assert.ok(match, `${what} must declare a z-index`);
  return Number(match[1]);
}

test('the trigger picker is positioned, so its z-index actually applies', () => {
  const className = pickerClassName();

  // Without a positioning class the z-index below is inert and the sidebar
  // covers the menu again. The transform on this element does not count.
  assert.match(
    className,
    /\b(relative|absolute|fixed|sticky)\b/,
    'the picker popover must be positioned for z-index to take effect',
  );
});

test('the trigger picker outranks the sidebar it used to hide behind', () => {
  const picker = zIndexOf(pickerClassName(), 'the picker popover');
  const sidebar = sidebarZIndex();

  // Compared, not hard-coded: raising the sidebar without raising the picker
  // brings the original bug straight back.
  assert.ok(
    picker > sidebar,
    `picker z-index (${picker}) must be greater than the sidebar's (${sidebar})`,
  );
});

test('the trigger picker sits at the same layer as every other popover', () => {
  const picker = zIndexOf(pickerClassName(), 'the picker popover');

  // This is the only hand-rolled floating surface in the app, which is how it
  // became the only one with no z-index. It should agree with the rest.
  for (const path of [
    'src/renderer/src/ui/popover.tsx',
    'src/renderer/src/ui/menu-parts.tsx',
    'src/renderer/src/ui/tooltip.tsx',
    'src/renderer/src/ui/select.tsx',
  ]) {
    const match = /\bz-(\d+)\b/.exec(source(path));
    assert.ok(match, `${path} was expected to declare a z-index`);
    assert.equal(
      picker,
      Number(match[1]),
      `the picker should share the popover layer used by ${path}`,
    );
  }
});
