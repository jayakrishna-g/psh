const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const originalLoad = Module._load;
const variant = { variant: 'nightly', electronUpdateChannel: 'nightly' };
const calls = [];
function provider(id) {
  return { id, label: id,
    detect: async () => { calls.push(['detect', id]); return { id, label: id, status: 'not_installed', version: null, detail: '', installCommand: 'install', canInstall: true }; },
    install: async () => { calls.push(['install', id]); return { ok: true, message: 'installed' }; },
  };
}
Module._load = function (request, parent, isMain) {
  if (request === 'cairnly-runtime-bindings/node') return { variant };
  if (request.endsWith('/extensions/orchestrator.js')) return { createExtensionContext: (x) => x };
  if (request.endsWith('/extensions/cairnly-cli.js')) return { cairnlyCliExtension: provider('cairnly-cli') };
  if (request.endsWith('/extensions/vscode-extension.js')) return { vscodeExtension: provider('vscode-extension') };
  return originalLoad.call(this, request, parent, isMain);
};
require('tsx/cjs');
const { listClientInstallations, installClientInstallation } = require('../src/main/services/client-installations.ts');
Module._load = originalLoad;

test('Nightly omits unpublished companion clients and refuses direct install requests', async () => {
  variant.variant = 'nightly'; variant.electronUpdateChannel = 'nightly'; calls.length = 0;
  assert.deepEqual(await listClientInstallations(), []);
  for (const id of ['cairnly-cli', 'vscode-extension']) {
    assert.equal((await installClientInstallation(id)).ok, false);
  }
  assert.deepEqual(calls, []);
});

test('stable and beta retain their companion client detection and installs', async () => {
  for (const channel of ['prod', 'beta']) {
    variant.variant = channel; variant.electronUpdateChannel = channel === 'beta' ? 'beta' : 'latest'; calls.length = 0;
    assert.deepEqual((await listClientInstallations()).map(x => x.id), ['cairnly-cli', 'vscode-extension']);
    assert.equal((await installClientInstallation('cairnly-cli')).ok, true);
    assert.ok(calls.some(x => x[0] === 'install'));
  }
});
