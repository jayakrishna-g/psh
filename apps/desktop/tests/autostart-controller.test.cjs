const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const Module = require('node:module');
const test = require('node:test');

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => '/test' } };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { createAutostartController, refreshAutostartRegistration } = require('../src/main/app/autostart.ts');
Module._load = originalLoad;

for (const [name, appImage, override, expected] of [
  ['AppImage', '/home/user/Cairnly Beta.AppImage', undefined, '/home/user/Cairnly Beta.AppImage'],
  ['explicit executable', '/home/user/Cairnly.AppImage', '/opt/cairnly/cairnly', '/opt/cairnly/cairnly'],
  ['deb/rpm', undefined, undefined, process.execPath],
  ['invalid relative AppImage', 'Cairnly.AppImage', undefined, process.execPath],
]) {
  test(`Linux startup resolves the persistent launcher: ${name}`, async (t) => {
    const previous = process.env.APPIMAGE;
    if (appImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = appImage;
    const root = await mkdtemp(join(tmpdir(), 'cairnly-startup-launcher-'));
    t.after(async () => {
      if (previous === undefined) delete process.env.APPIMAGE;
      else process.env.APPIMAGE = previous;
      await rm(root, { recursive: true, force: true });
    });
    const controller = createAutostartController({
      appId: 'test.cairnly', appName: 'Cairnly', platform: 'linux',
      xdgConfigHome: root, executablePath: override,
    });
    assert.equal((await controller.setEnabled(true)).enabled, true);
    const entry = await readFile(join(root, 'autostart', 'test.cairnly.desktop'), 'utf8');
    assert.ok(entry.includes(`Exec="${expected}" --background`), entry);
  });
}

for (const [label, enabled, pathMismatch, versionChanged, repairs] of [
  ['moved AppImage, same version', false, true, false, 1],
  ['upgraded enabled launcher', true, false, true, 1],
  ['unchanged enabled launcher', true, false, false, 0],
  ['OS disabled, same version', false, false, false, 0],
  ['OS disabled after upgrade', false, false, true, 0],
]) {
  test(`startup repair respects OS intent: ${label}`, async () => {
    let writes = 0;
    await refreshAutostartRegistration({
      status: async () => ({ supported: true, registered: true, enabled, requiresApproval: false, pathMismatch, detail: null }),
      setEnabled: async (value) => {
        assert.equal(value, true);
        writes += 1;
        return { supported: true, registered: true, enabled: true, requiresApproval: false, pathMismatch: false, detail: null };
      },
    }, versionChanged);
    assert.equal(writes, repairs);
  });
}

test('startup repair rejects an ineffective registration so the version is not stamped', async () => {
  await assert.rejects(
    refreshAutostartRegistration({
      status: async () => ({ supported: true, registered: true, enabled: false, requiresApproval: false, pathMismatch: true, detail: null }),
      setEnabled: async () => ({ supported: true, registered: true, enabled: false, requiresApproval: false, pathMismatch: true, detail: 'write denied' }),
    }, false),
    /write denied/,
  );
});
