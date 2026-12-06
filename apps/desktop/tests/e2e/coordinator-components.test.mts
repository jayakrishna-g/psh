import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const desktop = new URL('../../', import.meta.url);
const fixtures = new URL('./fixtures/', import.meta.url);
const require = createRequire(import.meta.url);

test('Space Assistant assignments and onboarding use the shared Base UI controls', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-coordinator-components-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Keep the controls, query state, reply timeline and CSS real. The host and
  // unrelated transcript leaves are outside this component integration test.
  const boundaries: Record<string, string> = {
    '@/providers/host-state-provider': 'export const useUser = () => ({ id: "coordinator-ui-user" });',
    '@/features/chat/components/message-bubble/link-actions': 'export function routeChatLink() { throw new Error("Unexpected navigation"); }',
    '@/features/chat/components/message-bubble/markdown-response': 'export const MarkdownResponse = ({ children }) => children;',
    '@/features/chat/components/message-bubble/assistant-message-body': 'export const TurnOutcomeNotice = () => null;',
    // The dialog does not call the separately tested onboarding hook.
    '@/lib/rpc': 'export function getElectronAPI() { throw new Error("Unexpected IPC"); }',
    '@/features/chat/state/chat-stream-store': 'export const chatStreamKey = () => { throw new Error("Unexpected stream access"); }; export const useChatStreamStore = chatStreamKey;',
  };
  await build({
    configFile: false, root: fileURLToPath(desktop), logLevel: 'warn',
    resolve: { alias: Object.entries(boundaries).map(([find], index) => ({ find, replacement: `\0coordinator-boundary:${index}` })).concat([
      { find: '@', replacement: fileURLToPath(new URL('src/renderer/src', desktop)) },
      { find: '@shared', replacement: fileURLToPath(new URL('src/shared', desktop)) },
    ]) },
    define: { 'process.env.NODE_ENV': '"test"' },
    plugins: [
      { name: 'coordinator-boundaries', load(id) {
        if (id.startsWith('\0coordinator-boundary:')) return Object.values(boundaries)[Number(id.split(':').at(-1))];
      } },
      tailwindcss(), react(),
    ],
    build: { outDir: root, emptyOutDir: false, minify: false,
      lib: { entry: fileURLToPath(new URL('coordinator-components-renderer.tsx', fixtures)), formats: ['iife'], name: 'CoordinatorComponents', fileName: () => 'renderer.js' },
      rollupOptions: { output: { assetFileNames: asset => asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]' } },
    },
  });
  await writeFile(join(root, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
  for (const scenario of ['assignments', 'intro']) {
    await t.test(scenario, { timeout: 15_000 }, async t => {
      const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(require('electron'), [fileURLToPath(new URL('coordinator-components-electron.cjs', fixtures)), root, scenario],
        { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const deadline = setTimeout(() => child.kill('SIGKILL'), 12_000);
      t.after(() => { clearTimeout(deadline); if (child.exitCode === null) child.kill('SIGKILL'); });
      let output = '';
      child.stdout?.on('data', data => { output += data; });
      child.stderr?.on('data', data => { output += data; });
      const [code, signal] = await once(child, 'exit');
      assert.equal(code, 0, `${output}\nElectron exit signal: ${signal}`);
      assert.match(output, /COORDINATOR_COMPONENTS_OK/);
    });
  }
});
