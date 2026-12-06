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
type HarnessFixtureWindow = Window & {
  chatRecovery: {
    setDraft(workspaceId: string, text: string, chatId: string): void;
    submissions: Array<{ text: string; preferences: { harness_id?: string; llm_id?: string | null; mode?: string | null; harness_options?: Record<string, string | boolean> } }>;
  };
};

test.before(async () => {
  root = await mkdtemp(join(tmpdir(), 'cairnly-harness-composer-'));
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'error',
    resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
    define: { 'process.env.NODE_ENV': '"test"' }, worker: { format: 'es' },
    plugins: [tailwindcss(), {
      name: 'harness-fixture-fonts',
      async load(id) {
        if (id.endsWith('/src/renderer/src/globals.css'))
          return (await readFile(id, 'utf8')).replace(/^@import '@fontsource[^']+';$/gm, '');
      },
      resolveId(id, importer) {
        if (/\/desktop-stream-manager(?:\.ts)?$/.test(id) && !importer?.endsWith('/chat-recovery-transport.ts'))
          return fileURLToPath(new URL('./fixtures/chat-recovery-transport.ts', import.meta.url));
      },
    }, react()],
    build: {
      outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('./fixtures/chat-recovery-renderer.tsx', import.meta.url)), formats: ['iife'], name: 'HarnessFixture', fileName: () => 'renderer.js' },
      rollupOptions: { output: { inlineDynamicImports: true, assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
});
test.after(async () => { if (root) await rm(root, { recursive: true, force: true }); });

test('Cairnly is default and Qoder can submit without selecting a Cairnly model', { timeout: 120_000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 700 }, deviceScaleFactor: 3 });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(pathToFileURL(join(root, 'index.html')).href + '#harness-composer');
  const harness = page.getByRole('combobox', { name: 'Harness', exact: true });
  await expect(harness).toContainText('Cairnly');
  await expect(page.getByRole('button', { name: 'Select model', exact: true })).toBeVisible();
  // Each harness wears its own mark: the Z mark for Cairnly, the registry's icon for Qoder.
  await expect(harness.locator('[data-agent-mark="cairnly"]')).toHaveCount(1);
  await harness.click();
  await expect(page.getByRole('option', { name: /Qoder/ }).locator('[data-agent-mark="qoder"]')).toHaveCount(1);
  await page.waitForTimeout(800);
  await page.screenshot({ path: join(tmpdir(), 'cairnly-harness-menu.png'), clip: { x: 120, y: 40, width: 360, height: 200 } });
  await page.getByRole('option', { name: /Qoder/ }).click();
  await expect(harness).toContainText('Qoder');
  await expect(page.getByRole('button', { name: 'Select model', exact: true })).toHaveCount(0);
  // Attachments reach an external agent as saved files.
  await expect(page.locator('[data-composer-add-menu]')).toBeEnabled();
  // Qoder's own modes and models sit in Cairnly's mode and model pickers.
  const mode = page.getByRole('combobox', { name: 'Mode', exact: true });
  await expect(mode).toContainText('Default');
  const model = page.getByRole('button', { name: 'Model', exact: true });
  await expect(model).toContainText('Auto');
  await expect(model).toHaveAttribute('data-model-picker-trigger', 'true');
  await model.click();
  await page.getByRole('menuitem', { name: /Deep/ }).click();
  await page.keyboard.press('Escape');
  await expect(model).toContainText('Deep');
  // Qoder offers effort for its reasoning model; it shows beside the model, as Cairnly's does.
  await expect(model).toContainText('High');
  // Fast mode is a toggle of its own beside the model, as T3 Code shows it.
  const fast = page.getByRole('button', { name: 'Fast mode', exact: true });
  await expect(fast).toHaveText('Fast');
  await expect(fast).toHaveAttribute('aria-pressed', 'false');
  await fast.click();
  await expect(fast).toHaveAttribute('aria-pressed', 'true');
  // Its other settings sit in one named menu, not as bare "Off" / "Default" controls.
  const more = page.locator('[data-harness-more-settings]');
  await expect(more).toHaveText(/Settings/);
  await more.click();
  await expect(page.getByRole('menuitemcheckbox', { name: /Fast mode/ })).toHaveCount(0);
  await page.getByRole('menuitemradio', { name: 'reviewer' }).click();
  await page.keyboard.press('Escape');
  // The agent's own commands are in the `/` menu; picking one types it in.
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await page.keyboard.type('/rev');
  const command = page.getByRole('button', { name: /^\/review/ });
  await expect(command).toContainText('Review the changes');
  await page.keyboard.press('Enter');
  await expect(editor).toContainText('/review');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await page.evaluate(() => (window as HarnessFixtureWindow).chatRecovery.setDraft('remote-project', 'hello through ACP', 'capability-chat'));
  const send = page.locator('.cairnly-chat-composer-send');
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => page.evaluate(() => (window as HarnessFixtureWindow).chatRecovery.submissions.length)).toBe(1);
  const submission = await page.evaluate(() => (window as HarnessFixtureWindow).chatRecovery.submissions[0]);
  assert.equal(submission.text, 'hello through ACP');
  assert.equal(submission.preferences.harness_id, 'qoder');
  assert.equal(submission.preferences.llm_id, null);
  assert.deepEqual(submission.preferences.harness_options, { model: 'deep', fast: 'on', agent: 'reviewer' });
  // Sending does not lock the harness; the chat may change it between turns.
  await expect(harness).toBeEnabled();
  // The agent's plan mode is Cairnly's Plan mode: picking it turns Plan on, and
  // picking another mode turns it off again.
  await mode.click();
  await page.getByRole('option', { name: /^Plan/ }).click();
  await expect(mode).toContainText('Plan');
  const sendAgain = async (text: string) => {
    const count = await page.evaluate(() => (window as HarnessFixtureWindow).chatRecovery.submissions.length);
    await page.evaluate(draft => (window as HarnessFixtureWindow).chatRecovery.setDraft('remote-project', draft, 'capability-chat'), text);
    await send.click();
    await expect.poll(() => page.evaluate(() => (window as HarnessFixtureWindow).chatRecovery.submissions.length)).toBe(count + 1);
    return page.evaluate(index => (window as HarnessFixtureWindow).chatRecovery.submissions[index].preferences, count);
  };
  const planned = await sendAgain('plan it');
  assert.equal(planned.mode, 'plan');
  assert.equal(planned.harness_options?.mode, 'plan');
  await mode.click();
  await page.getByRole('option', { name: /^Default/ }).click();
  const unplanned = await sendAgain('now build it');
  assert.equal(unplanned.mode, 'edit');
  assert.equal(unplanned.harness_options?.mode, 'default');
  await page.screenshot({ path: join(tmpdir(), 'cairnly-acp-composer.png') });
  assert.deepEqual(errors, []);
});

test('a harness missing from the remote Space cannot be selected', { timeout: 30_000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(join(root, 'index.html')).href + '#harness-composer-unavailable');
  const harness = page.getByRole('combobox', { name: 'Harness', exact: true });
  await expect(harness).toContainText('Cairnly');
  await harness.click();
  await expect(page.getByRole('option', { name: /Qoder/ })).toHaveAttribute('aria-disabled', 'true');
});

test('a harness that cannot be reached says so instead of showing no controls', { timeout: 120_000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(join(root, 'index.html')).href + '#harness-composer-harness-down');
  const harness = page.getByRole('combobox', { name: 'Harness', exact: true });
  await harness.click();
  await page.getByRole('option', { name: /Qoder/ }).click();
  const status = page.locator('[data-harness-settings-status="error"]');
  await expect(status).toContainText("Couldn't reach Qoder");
  await expect(status).toHaveAttribute('title', /Qoder is not signed in/);
});

test('with external agents switched off the composer offers only Cairnly', { timeout: 60_000 }, async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(join(root, 'index.html')).href + '#harness-composer-acp-off');
  await expect(page.getByRole('button', { name: 'Select model', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Harness', exact: true })).toHaveCount(0);
});
