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
  const root = await mkdtemp(join(tmpdir(), 'zod-autostart-'));
  const desktopFile = join(root, 'autostart', 'com.zod.desktop.desktop');
  const controller = createLinuxAutostartController({
    appName: 'Zod',
    desktopFile,
    executablePath: '/opt/Zod App/zod',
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
  assert.match(content, /^Exec="\/opt\/Zod App\/zod" --background$/m);
  assert.match(content, /^X-GNOME-Autostart-enabled=true$/m);

  const disabled = await controller.setEnabled(false);
  assert.equal(disabled.registered, false);
  assert.equal(disabled.enabled, false);
});

test('linux desktop entry escapes executable arguments', () => {
  const content = buildLinuxDesktopEntry('Zod', '/opt/$Zod/`runtime`/zod');
  assert.match(content, /Exec="\/opt\/\\\$Zod\/\\`runtime\\`\/zod" --background/);
});

test('linux autostart distinguishes stale executable paths from an OS-disabled entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'zod-autostart-status-'));
  const desktopFile = join(root, 'autostart', 'com.zod.desktop.desktop');
  const controller = createLinuxAutostartController({
    appName: 'Zod',
    desktopFile,
    executablePath: '/opt/Zod/zod',
  });

  await controller.setEnabled(true);
  await writeFile(desktopFile, buildLinuxDesktopEntry('Zod', '/old/Zod/zod'), 'utf8');
  const stale = await controller.status();
  assert.equal(stale.enabled, false);
  assert.equal(stale.pathMismatch, true);

  const disabledContent = buildLinuxDesktopEntry('Zod', '/old/Zod/zod')
    .replace('Hidden=false', 'Hidden=true');
  await writeFile(desktopFile, disabledContent, 'utf8');
  const disabled = await controller.status();
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.pathMismatch, false);
  assert.match(disabled.detail ?? '', /disabled/i);
});
