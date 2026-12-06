import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, expect } from '@playwright/test';

const desktop = new URL('../../', import.meta.url);
let root: string;

test.before(async () => {
  root = await mkdtemp(join(tmpdir(), 'cairnly-cache-usage-'));
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'error',
    resolve: { alias: {
      '@': fileURLToPath(new URL('src/renderer/src', desktop)),
      '@shared': fileURLToPath(new URL('src/shared', desktop)),
    } },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [tailwindcss(), {
      name: 'cache-fixture-fonts',
      async load(id) {
        if (id.endsWith('/src/renderer/src/globals.css'))
          return (await readFile(id, 'utf8')).replace(/^@import '@fontsource[^']+';$/gm, '');
      },
    }, react()],
    build: {
      outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/cache-usage-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'CacheFixture', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: 'style.[ext]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
});
test.after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

test('cached input percentage updates during streaming and survives reload without technical cache details', { timeout: 120_000 }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(pathToFileURL(join(root, 'index.html')).href);
  await page.getByRole('button', { name: /Token consumption/ }).click();
  const dialog = page.getByRole('dialog');
  const count = (label: string) => dialog.getByText(label, { exact: true }).locator('..');
  await expect(count('Cached')).toHaveText('Cached0%');
  await expect(dialog.getByText('Cache read', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Cache write', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Cache reads and writes are included in input tokens.')).toHaveCount(0);
  const usage = { input_tokens: 1000, output_tokens: 20, total_tokens: 1020, cache_read_tokens: 600, cache_write_tokens: 100 };
  await page.evaluate((usage) => (window as any).cacheFixture.event('usage', usage), usage);
  // Reads / input = 60%; writes and output do not enter the ratio.
  await expect(count('Cached')).toHaveText('Cached60%');
  await expect(count('Total tokens')).toHaveText('Total tokens1.0k');
  // Weight by cumulative input instead of averaging request percentages.
  await page.evaluate((usage) => {
    (window as any).cacheFixture.event('usage', usage);
    (window as any).cacheFixture.event('context_usage', { context_tokens_estimate: 1200 });
  }, { input_tokens: 5000, output_tokens: 20, total_tokens: 5020, cache_read_tokens: 0, cache_write_tokens: 4000 });
  await expect(count('Cached')).toHaveText('Cached10%');
  const summary = await page.evaluate(() => (window as any).cacheFixture.snapshot().chat);
  assert.equal(summary.cumulative_usage.total_tokens, 6040);
  assert.equal(summary.cumulative_usage.cache_read_tokens, 600);
  assert.equal(summary.cumulative_usage.cache_write_tokens, 4100);
  await page.reload();
  await page.waitForFunction(() => !!(window as any).cacheFixture);
  await page.evaluate((chat) => (window as any).cacheFixture.hydrate({ ...chat, messages: [] }), summary);
  await page.getByRole('button', { name: /Token consumption/ }).click();
  await expect(count('Cached')).toHaveText('Cached10%');
  await expect(count('Total tokens')).toHaveText('Total tokens6.0k');
  // Chats from older runtimes omit cache counts; no NaN/Infinity in the UI.
  await page.evaluate((chat) => (window as any).cacheFixture.hydrate({ ...chat, messages: [], cumulative_usage: { input_tokens: 1000, output_tokens: 20, total_tokens: 1020 } }), summary);
  await expect(count('Cached')).toHaveText('Cached0%');
  assert.deepEqual(errors, []);
});
