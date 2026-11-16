import assert from 'node:assert/strict';
import test from 'node:test';
import { composerModeFromDefault } from '../src/renderer/src/features/settings/lib/permission-mode.ts';

test('new chat defaults map Auto to the runtime mode and flag', () => {
  assert.deepEqual(composerModeFromDefault('auto'), { mode: 'edit', auto_mode: true });
  for (const mode of ['edit', 'plan', 'dangerous-edit']) {
    assert.deepEqual(composerModeFromDefault(mode), { mode, auto_mode: false });
  }
});

test('an unset default is Approve for me', () => {
  // The product default. Reported from the field: people expected "Approve
  // for me" out of the box and got Ask Permission, because unset resolved to
  // the same thing as an explicit "Ask Permission".
  assert.deepEqual(composerModeFromDefault(null), { mode: 'edit', auto_mode: true });
});

test('an unrecognized default is not Approve for me', () => {
  // Unset and unreadable are different. A malformed or future value must not
  // silently start auto-approving; the Runtime parser takes the same line
  // (`auto_mode=raw.get("auto_mode") is True`). If these two disagree the
  // posture shown is not the posture in force.
  assert.deepEqual(composerModeFromDefault('invalid'), { mode: 'edit', auto_mode: false });
  assert.deepEqual(composerModeFromDefault(''), { mode: 'edit', auto_mode: false });
});

test('choosing Ask Permission explicitly still means Ask Permission', () => {
  // The setting has to be able to turn it off, or the default is a trap.
  assert.deepEqual(composerModeFromDefault('edit'), { mode: 'edit', auto_mode: false });
});
