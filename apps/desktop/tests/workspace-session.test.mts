import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test from 'node:test';
import { selectScratchpadFolder } from '../src/main/ipc/scratchpad-folder-selection.ts';
import { folderPickerDefaultPath } from '../src/main/workspaces/recent-folders.ts';

test('Scratchpad folder selection uses the read-only workspace session lookup', async () => {
  const lookedUp: string[] = [];
  const orchestrator = {
    getWorkspaceSession: async (workspaceId: string) => {
      lookedUp.push(workspaceId);
      return { kind: 'local' as const };
    },
  };
  let pickerCalls = 0;

  const selected = await selectScratchpadFolder(
    orchestrator,
    'workspace-1',
    async () => {
      pickerCalls += 1;
      return { canceled: false, filePaths: ['/projects/context'] };
    },
  );

  assert.equal(selected, '/projects/context');
  assert.deepEqual(lookedUp, ['workspace-1']);
  assert.equal(pickerCalls, 1);
});

test('Scratchpad folder selection rejects remote and invalid workspaces before opening a dialog', async () => {
  let pickerCalls = 0;
  const pickFolder = async () => {
    pickerCalls += 1;
    return { canceled: false, filePaths: ['/projects/context'] };
  };
  const remote = {
    getWorkspaceSession: async () => ({ kind: 'ssh' as const }),
  };

  await assert.rejects(
    selectScratchpadFolder(remote, 'remote-workspace', pickFolder),
    /unavailable for remote workspaces/,
  );
  await assert.rejects(
    selectScratchpadFolder(remote, '../invalid', pickFolder),
    /valid workspace/,
  );
  assert.equal(pickerCalls, 0);
});

test('Scratchpad folder selection preserves a canceled picker as no selection', async () => {
  const local = {
    getWorkspaceSession: async () => ({ kind: 'local' as const }),
  };
  assert.equal(
    await selectScratchpadFolder(
      local,
      'workspace-1',
      async () => ({ canceled: true, filePaths: [] }),
    ),
    null,
  );
});

test('folder pickers open beside the most recent project that still exists', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cairnly-folder-picker-'));
  try {
    const projects = join(home, 'projects');
    mkdirSync(join(projects, 'cairnly'), { recursive: true });
    const store = (recentFolders: string[]) => ({ get: () => recentFolders }) as never;

    assert.equal(await folderPickerDefaultPath(store([join(home, 'gone', 'app'), join(projects, 'cairnly')])), projects);
    assert.equal(await folderPickerDefaultPath(store([parse(home).root])), undefined, 'a root has nothing above it');
    assert.equal(await folderPickerDefaultPath(store([])), undefined, 'no history keeps the platform default');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
