import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as bundle } from 'esbuild';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const desktop = fileURLToPath(new URL('../../', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const require = createRequire(import.meta.url);

test(
  'embedded browser native regression journeys',
  {
    timeout: 120_000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'cairnly-browser-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await symlink(
      join(desktop, '../node_modules'),
      join(root, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const importerPath = join(root, 'importer.cjs');
    await bundle({
      entryPoints: [
        join(desktop, 'src/main/services/browser/BrowserImportService.ts'),
      ],
      outfile: importerPath,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['sql.js', 'parse5'],
      define: {
        'import.meta.url': JSON.stringify(pathToFileURL(importerPath).href),
      },
    });
    await bundle({
      entryPoints: [join(desktop, 'src/main/ipc/browser-import.ts')],
      outfile: join(root, 'import-ipc.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
    });
    await bundle({
      entryPoints: [join(desktop, 'src/main/ipc/browser.ts')],
      outfile: join(root, 'browser-ipc.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
    });
    const managerPath = join(root, 'manager.cjs');
    await bundle({
      entryPoints: [
        join(desktop, 'src/main/services/browser/BrowserViewManager.ts'),
      ],
      outfile: managerPath,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      define: {
        'import.meta.url': JSON.stringify(pathToFileURL(managerPath).href),
      },
    });
    await bundle({
      entryPoints: [
        join(desktop, 'src/main/services/browser/BrowserLibraryService.ts'),
      ],
      outfile: join(root, 'library.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
    });
    await bundle({
      entryPoints: [
        join(desktop, 'src/main/services/browser/ChatBrowserService.ts'),
      ],
      outfile: join(root, 'service.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
    });
    // The webview journey drives tabs through the desktop MCP's own router, and
    // attaches guests through the app window's own hardening.
    await bundle({
      entryPoints: [
        join(desktop, 'src/main/services/desktop-mcp/DesktopMcpToolRouter.ts'),
      ],
      outfile: join(root, 'mcp-router.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
    });
    await bundle({
      entryPoints: [
        join(desktop, 'src/main/services/browser/browser-webview-attach.ts'),
      ],
      outfile: join(root, 'webview-attach.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
    });
    await build({
      configFile: false,
      root: desktop,
      resolve: {
        alias: {
          '@': join(desktop, 'src/renderer/src'),
          '@shared': join(desktop, 'src/shared'),
        },
      },
      define: { 'process.env.NODE_ENV': '"test"' },
      build: {
        outDir: root,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: join(fixtures, 'browser-renderer.tsx'),
          formats: ['es'],
          name: 'BrowserFixture',
          fileName: () => 'renderer.js',
        },
        rollupOptions: {
          output: {
            assetFileNames: (asset) =>
              asset.name?.endsWith('.css') ? 'renderer.css' : '[name][extname]',
          },
        },
      },
      plugins: [tailwindcss(), react()],
      logLevel: 'warn',
    });
    await writeFile(
      join(root, 'index.html'),
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root" style="height:100vh"></div><script type="module" src="renderer.js"></script></body></html>',
    );
    for (const scenario of process.env.CAIRNLY_BROWSER_SCENARIOS?.split(',') ?? [
      'unavailable',
      'presentation',
      'chat-retention',
      'visibility',
      'overlay',
      'keyboard',
      'library',
      'preferences',
      'new-tab',
      'new-tab-creation',
      'responsive',
      'appearance',
      'history',
      'history-shutdown',
      'import',
      'import-boundary',
      'import-owner-cleanup',
      'import-profile',
      'omnibar',
      'address',
      'navigation',
      'find',
      'context-menu',
      'error',
      'webview',
    ]) {
      t.signal.throwIfAborted();
      await t.test(scenario, { timeout: 25_000 }, async (t) => {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        if (scenario === 'webview') env.CAIRNLY_BROWSER_WEBVIEW = '1';
        const executable =
          process.env.CAIRNLY_ELECTRON_EXECUTABLE ?? require('electron');
        const args = [join(fixtures, 'browser-electron.cjs'), root, scenario];
        if (process.platform === 'linux' && process.getuid?.() === 0)
          args.unshift('--no-sandbox');
        const child = spawn(executable, args, {
          env,
          signal: t.signal,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', (data) => {
          output += data;
        });
        child.stderr.on('data', (data) => {
          output += data;
        });
        const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
        t.after(() => {
          clearTimeout(timer);
          if (child.exitCode === null) child.kill('SIGKILL');
        });
        const code = await new Promise((resolve, reject) => {
          child.once('close', resolve);
          child.once('error', reject);
        });
        assert.equal(
          code,
          0,
          `${output}\nElectron signal: ${child.signalCode}`,
        );
        assert.match(output, /browser journey passed/);
        if (scenario === 'history-shutdown') {
          const saved = JSON.parse(
            await readFile(
              join(root, `${scenario}-${child.pid}-library.json`),
              'utf8',
            ),
          );
          assert.ok(
            saved.history.some(
              (entry: { title: string }) => entry.title === 'Flushed at quit',
            ),
            'native quit must durably drain the final history batch',
          );
        }
        if (output.includes('OS focus assertion unavailable'))
          t.diagnostic(
            'OS focus assertion unavailable: fixture window is not foreground.',
          );
      });
    }
  },
);
