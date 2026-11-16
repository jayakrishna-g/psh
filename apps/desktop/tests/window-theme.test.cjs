const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const windows = [];
const listeners = new Map();
class FakeWindow {
  // Electron reports a transparent background without its alpha.
  constructor(background) { this.background = background; this.destroyed = false; windows.push(this); }
  static getAllWindows() { return windows; }
  isDestroyed() { return this.destroyed; }
  getBackgroundColor() { return this.background; }
  setBackgroundColor(color) { this.background = color; }
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return {
    BrowserWindow: FakeWindow,
    ipcMain: { on: (channel, listener) => listeners.set(channel, listener) },
    nativeTheme: { themeSource: 'system' },
  };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { installWindowTheme, keepWindowTransparent } = require('../src/main/app/window-theme.ts');
const { IPC } = require('../src/shared/channels.ts');
Module._load = originalLoad;

test('a theme change repaints opaque windows but leaves the Pet transparent', () => {
  const values = new Map();
  installWindowTheme({ get: (key) => values.get(key), set: (key, value) => values.set(key, value) });
  const main = new FakeWindow('#1A1A1A');
  const pet = new FakeWindow('#000000');
  keepWindowTransparent(pet);

  listeners.get(IPC.windowTheme)({}, { source: 'dark', background: '#0b0b0c' });

  assert.equal(main.background, '#0b0b0c');
  assert.equal(pet.background, '#000000');
  assert.deepEqual(values.get('windowTheme'), { source: 'dark', background: '#0b0b0c' });
});
