import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { onRendererWarning } from '../renderer-imports';

test('renderer compilation rejects unresolved CommonJS dependencies', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-renderer-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, 'entry.cjs');
  await writeFile(entry, 'module.exports = require("cairnly-missing-renderer-dependency");');
  await assert.rejects(build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: { entry, formats: ['es'] },
      rollupOptions: { onwarn: onRendererWarning },
    },
  }), /Unresolved renderer import.*cairnly-missing-renderer-dependency/);
});

test('ANSI output renderer bundles its dependencies without bare imports', async () => {
  // Command output is coloured through anser, a CommonJS package.
  const entry = fileURLToPath(new URL('../src/renderer/src/features/terminal/lib/ansi-style.ts', import.meta.url));
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: { entry, formats: ['es'] },
      rollupOptions: { onwarn: onRendererWarning },
    },
  });
  for (const bundle of [result].flat()) {
    assert.ok('output' in bundle);
    for (const output of bundle.output) {
      if (output.type !== 'chunk') continue;
      assert.deepEqual(output.imports, [], 'renderer dependencies must be bundled');
      assert.deepEqual(output.dynamicImports, []);
    }
  }
});
