import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildLinuxDesktopEntry,
  createLinuxAutostartController,
} from '../src/main/app/autostart-linux.ts';

test('linux autostart writes a background desktop entry and removes it cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'psh-autostart-'));
  const desktopFile = join(root, 'autostart', 'com.psh.desktop.desktop');
  const controller = createLinuxAutostartController({
    appName: 'psh',
    desktopFile,
    executablePath: '/opt/psh App/psh',
  });

  assert.deepEqual(await controller.status(), {
    supported: true,
    registered: false,
    enabled: false,
    requiresApproval: false,
    pathMismatch: false,
    detail: null,
  });

  const enabled = await controller.setEnabled(true);
  assert.equal(enabled.registered, true);
  assert.equal(enabled.enabled, true);
  const content = await readFile(desktopFile, 'utf8');
  assert.match(content, /^Exec="\/opt\/psh App\/psh" --background$/m);
  assert.match(content, /^X-GNOME-Autostart-enabled=true$/m);

  const disabled = await controller.setEnabled(false);
  assert.equal(disabled.registered, false);
  assert.equal(disabled.enabled, false);
});

test('linux desktop entry escapes executable arguments', () => {
  const content = buildLinuxDesktopEntry('psh', '/opt/$psh/`runtime`/psh');
  assert.match(content, /Exec="\/opt\/\\\$psh\/\\`runtime\\`\/psh" --background/);
});

test('linux autostart distinguishes stale executable paths from an OS-disabled entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'psh-autostart-status-'));
  const desktopFile = join(root, 'autostart', 'com.psh.desktop.desktop');
  const controller = createLinuxAutostartController({
    appName: 'psh',
    desktopFile,
    executablePath: '/opt/psh/psh',
  });

  await controller.setEnabled(true);
  await writeFile(desktopFile, buildLinuxDesktopEntry('psh', '/old/psh/psh'), 'utf8');
  const stale = await controller.status();
  assert.equal(stale.enabled, false);
  assert.equal(stale.pathMismatch, true);

  const disabledContent = buildLinuxDesktopEntry('psh', '/old/psh/psh')
    .replace('Hidden=false', 'Hidden=true');
  await writeFile(desktopFile, disabledContent, 'utf8');
  const disabled = await controller.status();
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.pathMismatch, false);
  assert.match(disabled.detail ?? '', /disabled/i);
});
