import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPythonServer } from '../../../../tests/fixtures/python-server.mjs';

const desktop = fileURLToPath(new URL('../../', import.meta.url));
const fixture = new URL('../../../runtime/tests/integration/coordinator_runtime_fixture.py', import.meta.url);

test('Space Assistant uses production Desktop main, preload and renderer against the real Runtime', { timeout: 240_000 }, async t => {
  await access(join(desktop, 'out/main/index.js'));
  await access(join(desktop, 'out/preload/index.js'));
  await access(join(desktop, 'out/renderer/index.html'));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cairnly-coordinator-native-')));
  const suffix = randomUUID().replaceAll('-', '');
  const appName = `Cairnly Space Assistant QA ${suffix}`;
  const variant = { variant: 'dev', appName, appId: `com.cairnly.coordinator.qa.${suffix}`, dataDir: `coordinator-qa-${suffix}`,
    runtimeCommand: 'cairnly-local-runtime-dev', cliCommand: 'cairnly-dev', cliPackageName: 'cairnly-cli-dev', electronUpdateChannel: 'latest' };
  const variantFile = join(root, 'variant.json');
  await writeFile(variantFile, JSON.stringify(variant));
  const processState: { child?: ReturnType<typeof spawn> } = {};
  const cleanup = async () => {
    const child = processState.child;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'exit');
      child.kill('SIGKILL');
      await closed;
    }
  };
  // Stop Electron before the shared Python helper tears its daemon down.
  t.after(cleanup);
  const gitEnv = { GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const runtime = await startPythonServer(t, fixture, { CAIRNLY_COORDINATOR_TEST_ROOT: root, CAIRNLY_VARIANT_FILE: variantFile, ...gitEnv });
  t.after(async () => {
    if (process.env.CAIRNLY_COORDINATOR_KEEP_TEST_ROOT !== '1') await rm(root, { recursive: true, force: true });
  });
  const state = await runtime.request('/test/state');
  const source = state.workspaces.find((row: { workspace_root: string }) => row.workspace_root.endsWith('/source') || row.workspace_root.endsWith('\\source'));
  assert.ok(source, 'Runtime fixture must seed its source repository');
  // This chat predates Desktop startup. The acceptance flow edits its draft
  // through the real UI, then verifies unrelated Space Assistant archives retain it.
  const survivor = await runtime.request(`/api/workspaces/${source.id}/chats`, {
    title: 'QA surviving source chat', composer_preferences: { mode: 'edit', auto_mode: false, llm_id: 'qa-model' },
  });
  assert.ok(survivor.chat_id, 'The existing source chat must be durable before Desktop loads its sidebar');
  const packageJson = JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8'));
  const appRoot = join(root, 'app');
  const appData = join(root, 'app-data');
  const profile = join(appData, appName);
  await Promise.all([mkdir(appRoot), mkdir(profile, { recursive: true }), mkdir(join(root, 'runtime-home'), { recursive: true })]);
  await symlink(join(desktop, 'out'), join(appRoot, 'out'), process.platform === 'win32' ? 'junction' : 'dir');
  await symlink(join(desktop, 'resources'), join(appRoot, 'resources'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(root, 'infra.env'), '');
  const now = new Date().toISOString();
  await writeFile(join(profile, 'config.json'), JSON.stringify({
    authenticatedUserId: 'qa-user', clientProfileId: `qa-${suffix}`, onboardingCompletedVersion: packageJson.version,
    onboarding: null, startAtLogin: false, startAtLoginInitialized: true,
    experimentalFeatures: { manager_thread: true, ssh_workspaces: false },
    currentFolder: null, lastActiveWorkspaceId: null, removedWorkspaces: [], remoteWorkspaces: [], chatIds: {},
    workspaces: [{ id: source.id, kind: 'local', label: 'QA source', workspaceRoot: source.workspace_root,
      workspaceKey: `local://${encodeURIComponent(source.workspace_root)}`, createdAt: now, updatedAt: now,
      appearance: { icon: 'git-branch', color: 'teal' } }],
  }));
  const preferences = { version: 21, state: { defaults: { llmId: 'qa-model', mode: 'edit', chatMode: 'code' },
    uiLanguage: 'en', desktopPet: { enabled: false, displayMode: 'shortcut', roaming: false, animations: false, petKey: 'cairnling', position: { x: 1, y: 1 } } } };
  const optionsFile = join(root, 'acceptance.json');
  await writeFile(optionsFile, JSON.stringify({ root, appRoot, appData, profile, runtimeUrl: runtime.url,
    sourceWorkspaceId: source.id, sourceRoot: source.workspace_root, sourceChatId: survivor.chat_id,
    appName, appId: variant.appId, preferences }));
  const driver = fileURLToPath(new URL('./fixtures/coordinator-runtime-electron.cjs', import.meta.url));
  // ESM keeps production privileged-scheme setup ahead of Electron's ready event.
  const bootstrap = `import driver from ${JSON.stringify(pathToFileURL(driver).href)};\n` +
    `const run = driver.install(${JSON.stringify(optionsFile)});\n` +
    `await import(${JSON.stringify(pathToFileURL(join(desktop, 'out/main/index.js')).href)});\n` +
    `void run().catch(driver.fail);\n`;
  await writeFile(join(appRoot, 'bootstrap.mjs'), bootstrap);
  await writeFile(join(appRoot, 'package.json'), JSON.stringify({ name: `coordinator-native-${suffix}`, version: packageJson.version, type: 'module', main: 'bootstrap.mjs' }));
  const shell = join(root, 'qa-shell');
  if (process.platform !== 'win32') {
    await writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n');
    await chmod(shell, 0o700);
  }
  const env = { ...process.env, ...gitEnv, LOAD_INFRA_ENV: '0', DEV_MODE: 'true',
    CAIRNLY_INFRA_ENV: join(root, 'infra.env'), CAIRNLY_VARIANT_FILE: variantFile, CAIRNLY_HOME: join(root, 'runtime-home'),
    CAIRNLY_DATA_DIR: join(root, 'runtime'), CAIRNLY_RUNTIME_URL: runtime.url,
    BASH_ENV: process.platform === 'win32' ? 'NUL' : '/dev/null',
    ...(process.platform !== 'win32' ? { SHELL: shell } : {}),
    REGISTRY_URL: runtime.url, API_GATEWAY_URL: runtime.url, SUPABASE_URL: runtime.url, SECRETS_URL: `${runtime.url}/test/public-secrets`,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_RENDERER_URL;
  const electron = createRequire(join(desktop, 'package.json'))('electron') as string;
  const child = spawn(electron, [appRoot], { cwd: appRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  processState.child = child;
  let output = '';
  child.stdout!.on('data', chunk => { output = (output + chunk).slice(-100_000); });
  child.stderr!.on('data', chunk => { output = (output + chunk).slice(-100_000); });
  const deadline = setTimeout(() => child?.kill('SIGKILL'), 210_000);
  t.after(() => clearTimeout(deadline));
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, `${output}\nNative test root: ${root}\nSignal: ${signal}`);
  assert.match(output, /COORDINATOR_NATIVE_ACCEPTANCE_OK/);
});
