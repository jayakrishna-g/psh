import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'esbuild';
const exec = promisify(execFile);
const desktop = fileURLToPath(new URL('../', import.meta.url));
const runtime = fileURLToPath(new URL('../../runtime/', import.meta.url));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

test('Electron Desktop completes the SSH connection lifecycle against a real remote runtime', {
  skip: process.env.CAIRNLY_RUN_SSH_E2E !== '1', timeout: 300_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-desktop-ssh-e2e-'));
  // Keep this fixture's connection identity separate from normal Desktop sessions.
  const identity = join(root, 'identity');
  await symlink(process.env.CAIRNLY_SSH_E2E_IDENTITY!, identity);
  await symlink(join(desktop, '../node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const env = { ...process.env, CAIRNLY_SSH_E2E_IDENTITY: identity };
  const setup = await exec('python3', [join(runtime, 'tests/ssh/environment.py')], { env, timeout: 150_000 });
  const remote = JSON.parse(setup.stdout);
  let child: ReturnType<typeof spawn> | undefined;
  t.diagnostic(`Isolated Desktop root: ${root}; remote root: ${remote.root}`);
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>((resolve) => child!.once('close', () => resolve()));
      child.kill('SIGKILL');
      await closed;
    }
    const command = [remote.python, remote.root + '/remote_fixture.py', 'cleanup'].map(quote).join(' ');
    await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none',
      '-p', String(remote.port), '-i', identity, remote.target, command], { env, timeout: 40_000 });
    const removeSnapshot = `import pathlib,shutil; root=pathlib.Path(${JSON.stringify(remote.root)}); `
      + 'assert root.name.startswith(".cairnly-ssh-e2e-"); shutil.rmtree(root/"python",ignore_errors=True)';
    await exec('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none',
      '-p', String(remote.port), '-i', identity, remote.target, `python3 -c ${quote(removeSnapshot)}`], { env, timeout: 40_000 });
  });
  await writeFile(join(root, 'remote.json'), JSON.stringify(remote));
  await writeFile(join(root, 'variant.json'), JSON.stringify(remote.variant));
  const bundle = join(root, 'main.cjs');
  await build({ entryPoints: [join(desktop, 'tests/e2e/fixtures/ssh-runtime-electron.ts')], outfile: bundle,
    bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'node-pty'], logLevel: 'silent',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(join(desktop, 'package.json')).href) },
    banner: { js: "process.on('uncaughtException', error => { console.error(error.stack); process.exit(1); });" },
  });
  const electron = createRequire(join(desktop, 'package.json'))('electron') as string;
  // Process-local macOS state-restoration opt-out; never change shared defaults.
  const launchArgs = [bundle, ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : [])];
  child = spawn(electron, launchArgs, { env: {
    ...env, ELECTRON_RUN_AS_NODE: '', SSH_E2E_LOCAL_ROOT: root,
    CAIRNLY_VARIANT_FILE: join(root, 'variant.json'), CAIRNLY_REQUIRED_RUNTIME_VERSION: remote.version,
    CAIRNLY_CLIENT_VERSION: remote.version, CAIRNLY_RUNTIME_URL: 'http://127.0.0.1:1',
    CAIRNLY_DATA_DIR: join(root, 'local-data'), CAIRNLY_RUNTIME_HOME: join(root, 'local-runtime'), LOAD_INFRA_ENV: '0',
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  const watchdog = setTimeout(() => child?.kill('SIGKILL'), 180_000);
  t.after(() => clearTimeout(watchdog));
  let output = '';
  const collect = (chunk: Buffer) => { output += chunk.toString(); appendFileSync(join(root, 'electron.log'), chunk); };
  child.stdout!.on('data', collect);
  child.stderr!.on('data', collect);
  const code = await new Promise<number | null>((resolve, reject) => { child!.once('close', resolve); child!.once('error', reject); });
  await writeFile(join(root, 'electron.log'), output);
  assert.equal(code, 0, output);
  assert.match(output, /"ok":true/);
  assert.ok(!(await readFile(join(root, 'desktop-store.json'), 'utf8')).includes('synthetic-session-'));
  t.diagnostic(output.split('\n').filter(line => line.startsWith('PASS ')).join('\n'));
});
