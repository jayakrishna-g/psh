import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, type Page } from 'playwright';

const desktop = new URL('../../', import.meta.url);
let root: string;

test.before(async () => {
  root = await mkdtemp(join(tmpdir(), 'cairnly-chat-streaming-'));
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'error',
    resolve: { alias: {
      '@': fileURLToPath(new URL('src/renderer/src', desktop)),
      '@shared': fileURLToPath(new URL('src/shared', desktop)),
    } },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [tailwindcss(), 
      {
        name: 'streaming-fixture-host',
        enforce: 'pre',
        resolveId(id) {
          if (id.endsWith('/dock-actions')) return '\0streaming-dock';
          if (id.endsWith('/host-state-provider')) return '\0streaming-host';
        },
        load(id) {
          // External panel navigation and Electron IPC are outside this
          // renderer fixture. The message, store, timeline and tool UI are real.
          if (id === '\0streaming-dock') return 'export const openChatAttachmentInPane = () => {}; export const openFileInFilesPane = () => {}; export const openUrlInBrowserPane = () => {}; export const showPaneTool = () => {}; export const addAnnotationToComposer = () => {}; export const editAnnotationInComposer = () => {}; export const openArtifactInPane = () => {}; export const openTaskInPane = () => {}; export const openBackgroundShellInPane = () => {};';
          if (id === '\0streaming-host') return 'export const useRuntimeUrlForWorkspace = () => null; export const useRuntimeUrl = () => null; export const useUser = () => null; export const getHostStateSnapshot = () => ({ user: null, runtimeUrl: null });';
        },
      },
      {
        name: 'streaming-fixture-fonts',
        async load(id) {
          if (!id.endsWith('/src/renderer/src/globals.css')) return;
          // Font binaries are unrelated to streaming behavior. Keep the real
          // app CSS and its fallback fonts without embedding font payloads.
          return (await readFile(id, 'utf8')).replace(/^@import '@fontsource[^']+';$/gm, '');
        },
      },
      react(),
    ],
    build: {
      outDir: root, emptyOutDir: false, minify: false,
      lib: {
        entry: fileURLToPath(new URL('./fixtures/chat-streaming-renderer.tsx', import.meta.url)),
        formats: ['iife'], name: 'StreamingFixture', fileName: () => 'renderer.js',
      },
      rollupOptions: { output: { assetFileNames: 'style.[ext]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
});
test.after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function event(page: Page, value: Record<string, unknown>) {
  await page.evaluate((event) => (window as any).streamingFixture.event(event), value);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

for (const settings of [
  { theme: 'light', width: 920, reducedMotion: 'no-preference' as const },
  { theme: 'dark', width: 360, reducedMotion: 'reduce' as const },
]) test(`streamed tool details persist through later calls and completion (${settings.theme}, ${settings.width}px)`, { timeout: 120_000 }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: settings.width, height: 800 }, reducedMotion: settings.reducedMotion });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('https://**/*', (route) => route.abort());
  await page.goto(pathToFileURL(join(root, 'index.html')).href);
  await page.waitForFunction(() => !!(window as any).streamingFixture);
  await page.evaluate((theme) => (window as any).streamingFixture.theme(theme), settings.theme);

  await event(page, { type: 'text_delta', text: 'I will inspect the implementation.\n\n' });
  await event(page, { type: 'reasoning_delta', text: 'Checking the implementation.' });
  const reasoning = page.locator('button[data-tool-row="reasoning"]');
  await reasoning.click();
  await event(page, { type: 'tool_call', call_id: 'read', name: 'read_file', arguments: '{"path":' });
  const group = page.locator('[data-tool-group]').first();
  assert.equal(await group.count(), 1, 'The first call already owns its persistent group');
  const header = group.locator(':scope > div button').first();
  await header.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('[data-tool-group] button')?.getAttribute('aria-expanded') === 'true');
  const readRow = group.locator('button[data-tool-row="read"]').last();
  await readRow.click();
  await page.evaluate(() => {
    (window as any).firstGroup = document.querySelector('[data-tool-group]');
    (window as any).firstTool = document.querySelectorAll('[data-tool-row="read"]')[1];
    (window as any).firstParagraph = document.querySelector('.cairnly-markdown p');
  });
  await event(page, { type: 'tool_call_args_delta', call_id: 'read', arguments: '"src/renderer/chat.tsx"}' });
  await event(page, { type: 'tool_result', call_id: 'read', name: 'read_file', output: 'First file contents' });
  await event(page, { type: 'tool_call', call_id: 'search', name: 'grep', arguments: '{"pattern":"stream"}' });
  assert.equal(await page.evaluate(() => (window as any).firstGroup === document.querySelector('[data-tool-group]')), true);
  assert.equal(await readRow.getAttribute('aria-expanded'), 'true', 'Opening a result survives the next call');
  assert.equal(await group.locator('[data-tool-run-fold]').count(), 0, 'No transient copies of old rows');
  assert.ok((await group.innerText()).includes('First file contents'));
  await event(page, { type: 'tool_result', call_id: 'search', name: 'grep', output: 'No matches found' });
  assert.equal(await header.locator('.shimmer').count(), 0, 'Settled calls stop shimmering before the turn ends');

  await event(page, { type: 'tool_call', call_id: 'cmd', name: 'execute', arguments: '{"command":"npm test"}' });
  await page.evaluate(() => (window as any).streamingFixture.liveOutput('Running tests\n12 tests passed'));
  const command = page.locator('button[data-tool-row="command"]');
  assert.equal(await command.count(), 1, 'Live command output is not hidden inside another tool group');
  await command.click();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const liveText = await page.locator('main').innerText();
  assert.ok(liveText.includes('12 tests passed'), liveText + '\n' + JSON.stringify(await page.evaluate(() => (window as any).streamingFixture.snapshot())));
  await event(page, { type: 'tool_call', call_id: 'last', name: 'read_file', arguments: JSON.stringify({ path: 'src/' + 'long-filename-'.repeat(40) + '.tsx' }) });
  assert.equal(await command.getAttribute('aria-expanded'), 'true');
  await event(page, { type: 'tool_result', call_id: 'cmd', name: 'execute', output: 'All tests passed' });
  await event(page, { type: 'tool_error', call_id: 'last', name: 'read_file', error: 'File not found' });
  await event(page, { type: 'text_delta', text: 'The result is **ready**.' });
  await page.evaluate(() => (window as any).streamingFixture.commit());
  await page.evaluate(() => (window as any).streamingFixture.complete());
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(() => (window as any).streamingFixture.completedLayouts()), 1);

  assert.equal(await page.evaluate(() => (window as any).firstGroup === document.querySelector('[data-tool-group]')), true, 'Completion keeps the existing activity DOM');
  assert.equal(await page.evaluate(() => (window as any).firstParagraph === document.querySelector('.cairnly-markdown p')), true, 'Earlier text does not remount');
  assert.equal(await readRow.getAttribute('aria-expanded'), 'true');
  assert.equal(await command.getAttribute('aria-expanded'), 'true', 'Opened terminals remain open at completion');
  assert.equal(await reasoning.getAttribute('aria-expanded'), 'true', 'Reasoning also retains its disclosure across a durable commit');
  assert.ok((await page.locator('main').innerText()).includes('All tests passed'));
  assert.ok((await page.locator('main').innerText()).includes('The result is ready.'));
  assert.equal(await page.locator('[data-tool-group="streaming"], .shimmer').count(), 0);
  assert.equal(await page.locator('[data-tool-group] [data-failed=true]').count(), 1);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Long tool targets fit a narrow conversation');
  assert.deepEqual(errors, []);
  if (process.env.STREAMING_UX_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.STREAMING_UX_SCREENSHOT_DIR, `streaming-${settings.theme}.png`), fullPage: true });
});

test('long tool targets fit a narrow conversation', { timeout: 120_000 }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, reducedMotion: 'reduce' });
  await page.goto(pathToFileURL(join(root, 'index.html')).href);
  await page.waitForFunction(() => !!(window as any).streamingFixture);
  await event(page, { type: 'tool_call', call_id: 'read', name: 'read_file', arguments: JSON.stringify({ path: 'src/' + 'long-filename-'.repeat(40) + '.tsx' }) });
  await event(page, { type: 'tool_error', call_id: 'read', name: 'read_file', error: 'File not found' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const row = page.locator('[data-tool-group] button').first();
  const file = await row.locator('span[title] > span').first().boundingBox();
  const failure = await row.getByText('Failed', { exact: true }).boundingBox();
  assert.ok(file && failure && file.x + file.width <= failure.x, 'A long file name must not cover the failure status');
  assert.equal(await row.getByText('Read', { exact: true }).evaluate((element) => element.scrollWidth <= element.clientWidth), true, 'The action remains readable beside a long target');
});

test('parallel tool calls show the call under review even after a later call arrives', { timeout: 120_000 }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(join(root, 'index.html')).href);
  await page.waitForFunction(() => !!(window as any).streamingFixture);
  await event(page, { type: 'tool_call', call_id: 'read', name: 'read_file', arguments: '{"path":"a.ts"}' });
  await event(page, { type: 'tool_call', call_id: 'search', name: 'grep', arguments: '{"pattern":"stream"}' });
  await page.evaluate(() => (window as any).streamingFixture.review('read_file'));
  const header = page.locator('[data-tool-group] button').first();
  assert.ok((await header.innerText()).includes('Reviewing'));
  await event(page, { type: 'tool_result', call_id: 'search', name: 'grep', output: 'No matches found' });
  assert.ok((await header.innerText()).includes('Reviewing'));
  await page.evaluate(() => (window as any).streamingFixture.review(null));
  await event(page, { type: 'tool_result', call_id: 'read', name: 'read_file', output: 'File contents' });
  assert.equal(await header.locator('.shimmer').count(), 0);
});

test('cold history keeps the final answer visible and makes earlier work available on demand', { timeout: 120_000 }, async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(join(root, 'index.html')).href + '#history');
  const work = page.getByRole('button', { name: /^Worked/ });
  await work.waitFor();
  assert.equal(await work.getAttribute('aria-expanded'), 'false');
  assert.ok((await page.locator('main').innerText()).includes('The final answer.'));
  assert.equal((await page.locator('main').innerText()).includes('I will inspect it.'), false);
  await work.click();
  assert.equal(await work.getAttribute('aria-expanded'), 'true');
  assert.ok((await page.locator('main').innerText()).includes('I will inspect it.'));
});
