import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { sshExecSafeAsync } from '../src/main/ssh/bootstrap.ts';

const mainRoot = fileURLToPath(new URL('../src/main/', import.meta.url));

async function typescriptFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return typescriptFiles(path);
    return entry.isFile() && entry.name.endsWith('.ts') ? [path] : [];
  }));
  return nested.flat();
}

test('Electron main never blocks on synchronous child processes', async () => {
  const offenders: string[] = [];
  for (const path of await typescriptFiles(mainRoot)) {
    const source = await readFile(path, 'utf8');
    for (const match of source.matchAll(/\b(?:execFileSync|execSync|spawnSync)\s*\(/g)) {
      const line = source.slice(0, match.index).split('\n').length;
      offenders.push(`${relative(mainRoot, path)}:${line}`);
    }
  }

  assert.deepEqual(offenders, []);
});

test('Electron main limits synchronous filesystem calls to startup contracts', async () => {
  const uses: string[] = [];
  for (const path of await typescriptFiles(mainRoot)) {
    const source = await readFile(path, 'utf8');
    for (const match of source.matchAll(/\b([a-z][A-Za-z0-9]*Sync)\s*\(/g)) {
      uses.push(`${relative(mainRoot, path)}:${match[1]}`);
    }
  }

  assert.deepEqual(uses.sort(), [
    // electron-log calls its archive hook synchronously before its next write;
    // it runs only when one launch has logged 10 MB.
    'app/log-files.ts:existsSync',
    'app/log-files.ts:renameSync',
    'config/infra-env.ts:existsSync',
    'config/infra-env.ts:readFileSync',
    // Windows only: finds the bundled ssh.exe for node-pty's synchronous spawn.
    'pty/ssh-executable.ts:readdirSync',
    'pty/ssh-executable.ts:statSync',
    'pty/ssh-executable.ts:statSync',
    'services/onboarding/index.ts:statSync',
    // One stat per configured host, so a missing IdentityFile is not passed to ssh.
    'ssh/config.ts:existsSync',
    'workspaces/workspace-manager.ts:existsSync',
    'workspaces/workspace-manager.ts:existsSync',
    // One stat per recycle-bin row, to say whether the folder is still there.
    'workspaces/workspace-manager.ts:existsSync',
  ].sort());
});

test('SSH timeout yields to Electron main and reports timeout instead of partial stdout', {
  skip: process.platform === 'win32',
}, async () => {
  const binDir = await mkdtemp(join(tmpdir(), 'cairnly-fake-ssh-'));
  const sshPath = join(binDir, 'ssh');
  const previousPath = process.env.PATH;
  await writeFile(sshPath, `#!/usr/bin/env node
process.stdout.write('{"ok":true,"paths":["partial');
setTimeout(() => {}, 500);
`, 'utf8');
  await chmod(sshPath, 0o700);
  process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`;

  try {
    const pending = sshExecSafeAsync({ host: 'fake', user: 'test' }, 'index', 75);
    let timerFired = false;
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        timerFired = true;
        resolve();
      }, 10);
    });
    assert.equal(timerFired, true, 'the event loop must run while SSH is pending');

    const result = await pending;
    assert.equal(result.ok, false);
    // The slot wait counts against the budget, so the reported figure is what remained.
    assert.match(result.stderr, /timed out after (?:7[0-5]|[1-6]?\d)ms/i);
    assert.doesNotMatch(result.stderr, /"paths"/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(binDir, { recursive: true, force: true });
  }
});
