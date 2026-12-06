import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, delimiter } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const desktop = resolve(import.meta.dirname, '..');
const runtime = resolve(desktop, '../runtime');
for (const scenario of ['late-ready', 'initialization-error', 'stop-pending']) {
  test(`native Desktop startup: ${scenario}`, {
    timeout: 120_000,
    skip: process.env.CAIRNLY_RUN_STARTUP_E2E !== '1' || process.platform === 'win32',
  }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'cairnly-startup-native-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const python = join(runtime, '.venv/bin/python');
    const fixture = join(runtime, 'tests/runtime/_daemon_control_process.py');
    const launcher = join(root, 'runtime-cli');
    await writeFile(launcher, `#!${python}\nimport runpy\nrunpy.run_path(${JSON.stringify(fixture)}, run_name="__main__")\n`, { mode: 0o700 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CAIRNLY_|RUNTIME_|PYAPP_)/.test(key)));
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, {
      PYTHONPATH: [runtime, resolve(desktop, '../../packages/cairnly-sdk')].join(delimiter),
      LOAD_INFRA_ENV: '0', DEV_MODE: 'true',
      DAEMON_CONTROL_TEST_ROOT: root, DAEMON_TEST_INIT_GATE: join(root, 'init-gate'),
      DAEMON_TEST_FAIL_INIT: scenario === 'initialization-error' ? '1' : '0',
      CAIRNLY_DATA_DIR: join(root, 'data'), CAIRNLY_RUNTIME_HOME: join(root, 'runtime'),
      CAIRNLY_RUNTIME_LOG_DIR: join(root, 'logs'), CAIRNLY_LOG_DIR: join(root, 'app-logs'),
    });
    await writeFile(join(root, 'config.json'), JSON.stringify({ launcher, env, scenario }));
    await build({ entryPoints: [join(desktop, 'src/preload/index.ts')], outfile: join(root, 'preload.cjs'),
      bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' });
    await build({ stdin: { loader: 'tsx', resolveDir: desktop, sourcefile: 'startup-renderer.tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { createRootRoute, createRouter, createMemoryHistory, RouterProvider } from '@tanstack/react-router';
      import i18next from 'i18next';
      import { initReactI18next } from 'react-i18next';
      import auth from '../../packages/localization/renderer/en/auth.json';
      import onboarding from '../../packages/localization/renderer/en/onboarding.json';
      import { RuntimeStep } from './src/renderer/src/features/onboarding/steps/RuntimeStep';
      import { LoginPage } from './src/renderer/src/features/auth/components/LoginPage';
      import { HostStateProvider, getHostStateSnapshot } from './src/renderer/src/providers/host-state-provider';
      import { runtimeJson } from 'cairnly-runtime-bindings/api';
      export { configureRuntimeClientIdentity } from 'cairnly-runtime-bindings/client-identity';
      export const snapshot = getHostStateSnapshot;
      export const workspaces = (url) => runtimeJson(url, '/api/workspaces');
      let root;
      let router;
      export function showOnboarding() {
        root.render(<HostStateProvider><div id="onboarding-startup"><RuntimeStep items={[{ id: 'runtime-ready', status: 'pending', actions: [] }]}
          busyAction="runtime-ready:setup" onRunAction={async () => {}} onRefresh={async () => {}} /></div></HostStateProvider>);
      }
      export function showLogin() {
        root.render(<RouterProvider router={router} />);
      }
      async function mount() {
        await i18next.use(initReactI18next).init({ lng: 'en', resources: { en: { auth, onboarding } } });
        const route = createRootRoute({ component: () => <HostStateProvider><LoginPage /></HostStateProvider> });
        router = createRouter({ routeTree: route, history: createMemoryHistory({ initialEntries: ['/'] }) });
        root = createRoot(document.getElementById('root'));
        showLogin();
      }
      mount();
    ` }, outfile: join(root, 'renderer.js'), bundle: true, platform: 'browser', format: 'iife', globalName: 'renderer',
      tsconfig: join(desktop, 'tsconfig.json'), define: { 'process.env.NODE_ENV': '"test"', 'import.meta.env': '{}' }, logLevel: 'silent' });
    await writeFile(join(root, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>');
    const evidence = process.env.CAIRNLY_STARTUP_EVIDENCE_DIR;
    if (evidence) { await mkdir(evidence, { recursive: true }); env.CAIRNLY_STARTUP_EVIDENCE_DIR = evidence; }
    const child = spawn(require('electron'), [join(import.meta.dirname, 'fixtures/runtime-startup-native.cjs'), root],
      { cwd: desktop, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const deadline = setTimeout(() => child.kill('SIGKILL'), 100_000);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    try {
      const code = await new Promise((yes, no) => { child.once('error', no); child.once('close', yes); });
      assert.equal(code, 0, output);
      assert.match(output, /Startup lifecycle verified/);
    } finally {
      clearTimeout(deadline);
      // Cleanup remains Runtime-owned even when the Electron assertion fails.
      await new Promise<void>(done => {
        const stop = spawn(launcher, ['stop', '--json'], { env, stdio: 'ignore' });
        stop.once('error', () => done()); stop.once('close', () => done());
      });
    }
  });
}
