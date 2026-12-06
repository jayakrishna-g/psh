import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const desktopRoot = resolve(import.meta.dirname, '..');
const runtimeRoot = resolve(desktopRoot, '../runtime');
const require = createRequire(import.meta.url);

test('runtime consumes the desktop MCP endpoint over Streamable HTTP', { timeout: 90_000 }, async (t) => {
  if (process.env.CAIRNLY_RUN_DESKTOP_MCP_RUNTIME_SMOKE !== '1') {
    t.skip('set CAIRNLY_RUN_DESKTOP_MCP_RUNTIME_SMOKE=1 to run the native cross-process smoke');
    return;
  }
  assert.ok(existsSync(join(desktopRoot, 'out/main/desktopMcpProcess.js')), 'Build Desktop before running this smoke');
  const python = join(runtimeRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  assert.ok(existsSync(python), 'Install the sibling Runtime test virtualenv first');
  const electron: string = require('electron');
  const root = mkdtempSync(join(tmpdir(), 'cairnly-desktop-mcp-smoke-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CAIRNLY_DESKTOP_MCP_SMOKE_ROOT: root,
    CAIRNLY_DESKTOP_MCP_SMOKE_PYTHON: python,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [join(import.meta.dirname, 'fixtures/desktop-mcp-native.cjs')], {
    cwd: desktopRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });
  const deadline = setTimeout(() => child.kill('SIGTERM'), 75_000);
  t.after(() => {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });
  const code = await new Promise<number | null>((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', resolveExit);
  });
  assert.equal(code, 0, output);
  assert.match(output, /runtime desktop MCP consumed desktop_ping/);
  assert.match(output, /native Electron MCP smoke passed/);
});
