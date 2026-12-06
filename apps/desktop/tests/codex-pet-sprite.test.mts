import assert from 'node:assert/strict';
import test from 'node:test';
import { codexPetFrame, codexPetPlayback } from '../src/renderer/src/features/desktop-pet/codex-pet-sprite.ts';
import { normalizeDesktopPet, patchDesktopPetPreference, showsMascot } from '../src/renderer/src/features/desktop-pet/pet-model.ts';

test('Codex v1 and v2 use shared state rows; reduced motion stays on a single frame', () => {
  assert.deepEqual(codexPetFrame('idle', 0, false), { row: 0, column: 0 });
  assert.deepEqual(codexPetFrame('walk', 9, false), { row: 1, column: 1 });
  assert.deepEqual(codexPetFrame('curious', 5, false), { row: 3, column: 1 });
  assert.deepEqual(codexPetFrame('working', 2, false), { row: 7, column: 2 });
  assert.deepEqual(codexPetFrame('waiting', 3, false), { row: 6, column: 3 });
  assert.deepEqual(codexPetFrame('sleep', 3, false), { row: 6, column: 3 });
  assert.deepEqual(codexPetFrame('celebrate', 4, false), { row: 4, column: 4 });
  assert.deepEqual(codexPetFrame('held', 7, false), { row: 0, column: 0 });
  assert.deepEqual(codexPetFrame('idle', 6, false), { row: 0, column: 0 });
  assert.deepEqual(codexPetFrame('celebrate', 5, false), { row: 4, column: 0 });
  assert.deepEqual(codexPetFrame('working', 19, true), { row: 7, column: 0 });
  assert.equal(codexPetPlayback('idle', 0, false, { frame: { width: 192, height: 208, columns: 8, rows: 9 },
    animations: {} }).intervalMs, 1680);
});

test('input-required status uses an imported pet\'s declared waiting animation', () => {
  assert.deepEqual(codexPetPlayback('waiting', 1, false, {
    frame: { width: 96, height: 104, columns: 8, rows: 9 },
    animations: { waiting: { frames: [48, 50], fps: 2, loop: true } },
  }), { row: 6, column: 2, intervalMs: 500 });
});

test('Pet choice defaults to no character and persists across unrelated preference patches', () => {
  const old = normalizeDesktopPet({ enabled: true });
  assert.equal(old.petKey, 'none');
  const custom = patchDesktopPetPreference(old, { petKey: 'installed:blue' });
  assert.equal(patchDesktopPetPreference(custom, { animations: false }).petKey, 'installed:blue');
  assert.equal(normalizeDesktopPet({ petKey: 'installed:../../secret' }).petKey, 'none');
  assert.equal(normalizeDesktopPet({ petKey: `installed:${encodeURIComponent('かわいい pet')}` }).petKey,
    `installed:${encodeURIComponent('かわいい pet')}`);
});

test('custom animation frames use the declared grid and frame rate', () => {
  const asset = { frame: { width: 96, height: 104, columns: 8, rows: 9 },
    animations: { idle: { frames: [0, 2], fps: 2, loop: true }, running: { frames: [56, 57], fps: 4, loop: true } } };
  assert.deepEqual(codexPetPlayback('working', 1, false, asset), { row: 7, column: 1, intervalMs: 250 });
  assert.deepEqual(codexPetPlayback('idle', 1, false, asset), { row: 0, column: 2, intervalMs: 500 });
  assert.deepEqual(codexPetPlayback('idle', 9, true, asset), { row: 0, column: 0, intervalMs: 500 });
  assert.equal(codexPetPlayback('curious', 9, false, { frame: asset.frame,
    animations: { waving: { frames: [24, 25], fps: 4, loop: false } } }).intervalMs, Infinity);
  assert.deepEqual(codexPetPlayback('working', 9, false, { frame: { width: 96, height: 104, columns: 4, rows: 2 },
    animations: {} }), { row: 0, column: 0, intervalMs: 120 });
});

test('movement uses the package\'s left and right running frames instead of mirroring one pose', () => {
  const frame = { width: 192, height: 208, columns: 8, rows: 9 };
  assert.deepEqual(codexPetPlayback('walk', 1, false, { frame, animations: {} }, 1),
    { row: 1, column: 1, intervalMs: 120 });
  assert.deepEqual(codexPetPlayback('walk', 1, false, { frame, animations: {} }, -1),
    { row: 2, column: 1, intervalMs: 120 });
  const animations = {
    'running-right': { frames: [8, 9], fps: 5, loop: true },
    'running-left': { frames: [16, 18], fps: 4, loop: true },
  };
  assert.deepEqual(codexPetPlayback('walk', 1, false, { frame, animations }, -1),
    { row: 2, column: 2, intervalMs: 250 });
});

test('the mascot shows only when switched on with a pet chosen', () => {
  assert.equal(showsMascot(normalizeDesktopPet({})), false, 'no built-in character: the default shows none');
  assert.equal(showsMascot(normalizeDesktopPet({ petKey: 'cairnling' })), false, 'a removed character falls back to none');
  assert.equal(showsMascot(normalizeDesktopPet({ petKey: 'installed:Fox' })), true);
  assert.equal(showsMascot(normalizeDesktopPet({ petKey: 'installed:Fox', enabled: false })), false);
});
