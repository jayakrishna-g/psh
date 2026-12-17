import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { build as esbuild } from 'esbuild';

const here = dirname(__filename);
const extensionRoot = join(here, '..');

test('CommonJS extension bundle activates with VS Code mocked', async () => {
  const tempDir = mkdtempSync(join(extensionRoot, '.tmp-psh-vscode-activation-'));
  try {
    const bundlePath = join(tempDir, 'extension.cjs');

    await esbuild({
      absWorkingDir: extensionRoot,
      entryPoints: ['src/extension.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: bundlePath,
      // The same externals as `build:extension`: the extension loads
      // psh-runtime-bindings from its installed package, not from the bundle.
      external: ['vscode', 'psh-runtime-bindings', 'psh-runtime-bindings/*'],
      logOverride: {
        'empty-import-meta': 'silent',
      },
    });

    const probePath = join(tempDir, 'probe.cjs');
    writeFileSync(probePath, `
const Module = require('node:module');
const originalLoad = Module._load;
const disposable = { dispose() {} };
const vscode = {
  window: {
    createOutputChannel() {
      return { info() {}, debug() {}, warn() {}, error() {}, dispose() {} };
    },
    registerWebviewViewProvider() { return disposable; },
    onDidChangeActiveTextEditor() { return disposable; },
  },
  workspace: {
    onDidChangeWorkspaceFolders() { return disposable; },
    workspaceFolders: undefined,
  },
  commands: {
    registerCommand() { return disposable; },
  },
  Uri: {
    joinPath(base, ...parts) {
      const fsPath = [base.fsPath, ...parts].join('/');
      return { fsPath, toString() { return fsPath; } };
    },
  },
};
Module._load = (request, parent, isMain) => (
  request === 'vscode'
    ? vscode
    : originalLoad.call(Module, request, parent, isMain)
);
const extension = require(${JSON.stringify(bundlePath)});
const subscriptions = [];
extension.activate({
  extensionUri: { fsPath: ${JSON.stringify(extensionRoot)} },
  extension: { packageJSON: { version: 'test' } },
  workspaceState: {
    get() { return undefined; },
    update() { return Promise.resolve(); },
  },
  subscriptions,
});
console.log('activated ' + subscriptions.length);
`);

    const probe = spawnSync(process.execPath, [probePath], {
      cwd: extensionRoot,
      encoding: 'utf-8',
      env: {
        ...process.env,
        PSH_VARIANT_FILE: join(extensionRoot, '..', '..', 'config', 'variant.dev.json'),
      },
    });
    assert.equal(probe.status, 0, probe.stderr || probe.stdout);
    assert.match(probe.stdout, /activated \d+/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
