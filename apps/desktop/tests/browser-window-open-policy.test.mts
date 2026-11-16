import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decideWindowOpen,
  isHttpUrl,
} from '../src/main/services/browser/window-open-policy.js';

// The dispositions below are not guesses — they were probed against this
// Electron build by driving a real WebContentsView. Notably every case except
// `window.open` with window features reports `foreground-tab`, including
// `mailto:`, which is why the scheme check has to come first.

test('a target=_blank link becomes a foreground tab', () => {
  assert.deepEqual(
    decideWindowOpen({ url: 'https://example.com/x', disposition: 'foreground-tab' }),
    { kind: 'tab', background: false },
  );
});

test('a modified click becomes a background tab', () => {
  assert.deepEqual(
    decideWindowOpen({ url: 'https://example.com/x', disposition: 'background-tab' }),
    { kind: 'tab', background: true },
  );
});

test('window.open with window features stays a real window', () => {
  // Popup-based OAuth: it posts back through `window.opener` and closes itself,
  // neither of which a side-panel tab can do. Turning this into a tab would
  // break sign-in flows.
  assert.deepEqual(
    decideWindowOpen({ url: 'https://accounts.example.com/auth', disposition: 'new-window' }),
    { kind: 'window' },
  );
});

test('an unrecognised disposition stays a real window', () => {
  // Fail towards today's behaviour rather than towards the new path.
  for (const disposition of ['default', 'other', 'save-to-disk', '']) {
    assert.deepEqual(
      decideWindowOpen({ url: 'https://example.com/x', disposition }),
      { kind: 'window' },
      `disposition ${JSON.stringify(disposition)} should stay a window`,
    );
  }
});

test('the scheme is checked before the disposition', () => {
  // Chromium reports `mailto:` as `foreground-tab` too. Branching on the
  // disposition first would try to open a mail link as a browser tab.
  assert.deepEqual(
    decideWindowOpen({ url: 'mailto:someone@example.com', disposition: 'foreground-tab' }),
    { kind: 'external' },
  );
  assert.deepEqual(
    decideWindowOpen({ url: 'slack://channel?id=1', disposition: 'foreground-tab' }),
    { kind: 'external' },
  );
  // A local file is not something a page gets to open in-app either.
  assert.deepEqual(
    decideWindowOpen({ url: 'file:///etc/passwd', disposition: 'foreground-tab' }),
    { kind: 'external' },
  );
});

test('isHttpUrl accepts only http and https', () => {
  assert.equal(isHttpUrl('http://example.com'), true);
  assert.equal(isHttpUrl('https://example.com'), true);
  assert.equal(isHttpUrl('file:///tmp/x'), false);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(isHttpUrl('not a url'), false);
  assert.equal(isHttpUrl(''), false);
});
