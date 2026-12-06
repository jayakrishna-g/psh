import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

// Catch stale imports in the shared fixture before every browser spec is
// blocked by a blank page. Compile the actual entrypoint, styles and aliases.
test('Cairnling preview bundles its real renderer entrypoint', { timeout: 60_000 }, async () => {
  const result = await build({
    configFile: fileURLToPath(new URL('../scripts/cairnling-preview/vite.config.ts', import.meta.url)),
    logLevel: 'silent',
    build: { write: false },
  });
  for (const bundle of [result].flat()) {
    assert.ok('output' in bundle);
    const entry = bundle.output.find((output) => output.type === 'chunk' && output.isEntry);
    assert.ok(entry, 'the preview needs an executable browser entrypoint');
    const html = bundle.output.find((output) => output.type === 'asset' && output.fileName === 'index.html');
    assert.ok(html && html.type === 'asset');
    assert.ok(String(html.source).includes(entry.fileName), 'HTML must load the compiled entrypoint');
  }
});
