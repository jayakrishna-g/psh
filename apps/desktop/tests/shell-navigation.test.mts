import assert from 'node:assert/strict';
import test from 'node:test';
import {
  terminalNavigationEntries,
  terminalPtyId,
} from '../src/renderer/src/chat-dock/shell-navigation.ts';
import {
  normalizeSecondarySidebarView,
  secondaryViewForTool,
} from '../src/renderer/src/chat-dock/secondary-navigation-tools.ts';
import type { PtySessionInfo } from '../src/shared/terminal-types.ts';

const session = (
  id: string,
  patch: Partial<PtySessionInfo> = {},
): PtySessionInfo => ({
  id,
  name: 'zsh',
  workspaceId: 'workspace',
  target: { type: 'local', cwd: '/tmp' },
  status: 'running',
  lifetime: 'workspace',
  attached: false,
  createdAt: 1,
  updatedAt: 1,
  cols: 80,
  rows: 24,
  exitCode: null,
  cwd: '/tmp',
  title: null,
  ...patch,
});
test('terminal navigator includes current tabs and detached user sessions only', () => {
  const open = {
    panelId: 'tool-terminal-1',
    ptyId: terminalPtyId('pane', 'tool-terminal-1'),
    name: 'Terminal',
  };
  const detached = session('pty:old-pane:tool-terminal-2');
  const entries = terminalNavigationEntries(
    [open],
    [
      session(open.ptyId, { attached: true, name: 'Development server' }),
      detached,
      session('pty:other:tool-terminal-3', { attached: true }),
      session('pty:other:tool-terminal-4', { workspaceId: 'other-workspace' }),
      session('pty:old-pane:tool-terminal-5', { lifetime: 'pane' }),
      session('inline-pty-auth'),
    ],
    'workspace',
  );
  assert.deepEqual(
    entries.map((entry) => entry.ptyId),
    [open.ptyId, detached.id],
  );
  assert.equal(entries[0].session?.name, 'Development server');
});
test('a pending detach cannot duplicate a terminal that still has an open tab', () => {
  const tab = {
    panelId: 'tool-terminal-1',
    ptyId: 'pty:old:tool-terminal-1',
    name: 'Restored shell',
  };
  assert.equal(
    terminalNavigationEntries([tab], [session(tab.ptyId)], 'workspace').length,
    1,
  );
  assert.equal(
    terminalNavigationEntries([tab], [], 'workspace')[0].panelId,
    tab.panelId,
  );
});
test('Shells selection persists and shell tabs share the navigator', () => {
  assert.equal(normalizeSecondarySidebarView('shells'), 'shells');
  assert.equal(secondaryViewForTool('background'), 'shells');
  assert.equal(secondaryViewForTool('terminal'), 'shells');
  assert.equal(secondaryViewForTool('memory'), 'memory');
  assert.equal(secondaryViewForTool('subagent'), undefined);
});
