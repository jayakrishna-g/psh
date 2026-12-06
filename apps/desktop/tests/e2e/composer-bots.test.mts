import type {} from "./fixtures/bots-test-globals";
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

test(
  'composer offers bots beside files, inserts a stable mention, restores its draft and submits',
  { timeout: 90_000 },
  async (t) => {
    const desktop = fileURLToPath(new URL('../../', import.meta.url));
    const root = await mkdtemp(join(tmpdir(), 'cairnly-bot-composer-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await build({
      configFile: false,
      root: desktop,
      logLevel: 'warn',
      resolve: {
        alias: {
          '@': join(desktop, 'src/renderer/src'),
          '@shared': join(desktop, 'src/shared'),
        },
      },
      define: { 'process.env.NODE_ENV': '"test"' },
      plugins: [
        tailwindcss(),
        {
          name: 'fixture-file-index',
          enforce: 'pre',
          resolveId(id) {
            if (id.endsWith('/use-workspace-path-index')) return '\0bot-files';
          },
          load(id) {
            if (id === '\0bot-files')
              return `export const useWorkspacePathIndex = () => ({data:{paths:['README.md']}}); export const derivePathSuggestions = (paths, query) => paths.filter(path => path.toLowerCase().includes(query.toLowerCase())).map(path => ({path, basename:path, kind:'file'}));`;
          },
        },
        react(),
      ],
      build: {
        outDir: root,
        emptyOutDir: false,
        minify: false,
        target: 'esnext',
        lib: {
          entry: join(desktop, 'tests/e2e/fixtures/composer-bots-renderer.tsx'),
          formats: ['es'],
          fileName: () => 'renderer.js',
        },
        rollupOptions: {
          output: {
            assetFileNames: (asset) =>
              asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]',
          },
        },
      },
    });
    await writeFile(
      join(root, 'index.html'),
      '<html lang="en"><head><title>Composer</title><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>',
    );
    const server = createServer(async (request, response) => {
      try {
        const path = new URL(request.url!, 'http://localhost').pathname;
        response.setHeader(
          'Content-Type',
          path.endsWith('.js')
            ? 'text/javascript'
            : path.endsWith('.css')
              ? 'text/css'
              : 'text/html',
        );
        response.end(
          await readFile(join(root, path === '/' ? 'index.html' : path)),
        );
      } catch {
        response.writeHead(404).end();
      }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const browser = await chromium.launch({ headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1100, height: 800 },
    });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await page.route('**/*', (route) =>
      route.request().url().startsWith(url) ? route.continue() : route.abort(),
    );
    await page.goto(url);
    const editor = page.getByRole('textbox');
    await editor.fill('@');
    await page.getByRole('button', { name: /IRON.*job failures/ }).waitFor();
    await page
      .getByRole('button', { name: 'README.md', exact: true })
      .waitFor();
    if (process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR) {
      await page.evaluate(() => window.botComposerTest.setDark(true));
      const menu = await page.locator('[data-composer-drawer]').boundingBox();
      const card = await page.locator('[data-composer-drawer-host]').boundingBox();
      assert.ok(menu && card);
      const clip = { x: Math.floor(Math.min(menu.x, card.x)), y: Math.floor(menu.y), width: Math.ceil(Math.max(menu.width, card.width)), height: Math.ceil(card.y + card.height - menu.y) };
      await page.screenshot({ path: join(process.env.CAIRNLY_BOTS_UI_ARTIFACT_DIR, 'bots-mention-picker.png'), clip });
    }
    await editor.fill('@failures');
    await page.getByRole('button', { name: /IRON.*job failures/ }).waitFor();
    await editor.press('Enter');
    await page.locator('[data-lexical-composer-bot=iron]').waitFor();
    assert.ok(
      (
        await page.evaluate(() => window.botComposerTest.text())
      ).includes('@bot:iron'),
    );
    await page.getByRole('button', { name: 'Restore draft' }).click();
    await page.locator('[data-lexical-composer-bot=iron]').waitFor();
    await editor.click();
    await editor.press('End');
    await editor.press('ControlOrMeta+End');
    await page.keyboard.type(' diagnose job 42');
    await editor.press('Enter');
    await page.waitForFunction(() =>
      document
        .querySelector('[data-submitted]')
        ?.textContent?.includes('@bot:iron'),
    );
    assert.match(
      await page.locator('[data-submitted]').innerText(),
      /@bot:iron\s+diagnose job 42/,
    );
    await editor.fill('@bot');
    await page.getByRole('button', { name: /Platform helper/ }).click();
    await page.locator('[data-lexical-composer-bot=helper]').waitFor();
    await page.evaluate(() => {
      window.botComposerTest.clear();
      window.botComposerTest.setAvailable(false);
    });
    await editor.fill('@');
    await page
      .getByRole('button', { name: 'README.md', exact: true })
      .waitFor();
    assert.equal(
      await page.getByRole('button', { name: /IRON.*job failures/ }).count(),
      0,
    );
    assert.deepEqual(errors, []);
  },
);
