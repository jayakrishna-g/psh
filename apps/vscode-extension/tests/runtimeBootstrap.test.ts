import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveRuntimeBootstrapOptions } from '../src/runtimeBootstrap.js';

test('resolveRuntimeBootstrapOptions enables repo source mode when runtime is a sibling package', () => {
  const existingPaths = new Set([
    '/Users/example/repo/apps/runtime/local_runtime/__main__.py',
    '/Users/example/repo/apps/runtime/pyproject.toml',
  ]);
  const options = resolveRuntimeBootstrapOptions({
    fsPath: '/Users/example/repo/apps/vscode-extension',
  } as never, '1.2.3', (path) => existingPaths.has(path));

  assert.deepEqual(options, {
    devSourceRun: true,
    repoRuntimeDir: '/Users/example/repo/apps/runtime',
  });
});

test('resolveRuntimeBootstrapOptions falls back to packaged mode when repo runtime sources are absent', () => {
  const options = resolveRuntimeBootstrapOptions({
    fsPath: '/tmp/fake-extension-install',
  } as never, '1.2.3', () => false);

  // The packaged runtime is installed under the psh home's runtime folder.
  assert.match(options.runtimeBinary ?? '', /[\\/]runtime[\\/]tools[\\/]bin[\\/]psh-local-runtime(?:\.exe)?$/);
  assert.equal(options.expectedRuntimeVersion, '1.2.3');
  assert.equal(typeof options.repairRuntime, 'function');
});
