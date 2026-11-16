import assert from 'node:assert/strict';
import test from 'node:test';

import { FileSaveCoordinator } from '../src/renderer/src/features/files/lib/file-save-coordinator.ts';
import { DraftAwareFileSaveController } from '../src/renderer/src/features/files/lib/draft-aware-file-save-controller.ts';
import type { WorkspaceFileWriteResult } from '../src/shared/fs-types.ts';

const SAVED = (revision: string): WorkspaceFileWriteResult => ({
  status: 'saved',
  path: 'file.ts',
  revision,
  sizeBytes: 1,
});

test('file save coordinator never persists until an explicit flush', async () => {
  const calls: Array<{ content: string; expectedRevision: string }> = [];
  const states: string[] = [];
  const coordinator = new FileSaveCoordinator({
    initialRevision: 'sha256:base',
    persist: async (content, expectedRevision) => {
      calls.push({ content, expectedRevision });
      return SAVED('sha256:next');
    },
    onStateChange: (state) => states.push(state.status),
    onSaved: () => {},
  });

  coordinator.change('one');
  coordinator.change('two');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, []);
  await coordinator.flush();

  assert.deepEqual(calls, [{ content: 'two', expectedRevision: 'sha256:base' }]);
  assert.deepEqual(states, ['pending', 'saving', 'saved']);
});

test('rapid typing only updates the manual-save buffer', async () => {
  const states: string[] = [];
  const calls: string[] = [];
  const coordinator = new FileSaveCoordinator({
    initialRevision: 'sha256:base',
    persist: async (content) => {
      calls.push(content);
      return SAVED('sha256:next');
    },
    onStateChange: (state) => states.push(state.status),
    onSaved: () => {},
  });

  for (let index = 1; index <= 1_000; index += 1) {
    coordinator.change(`content-${index}`);
  }
  assert.deepEqual(states, ['pending']);
  assert.deepEqual(calls, []);

  await coordinator.flush();
  assert.deepEqual(calls, ['content-1000']);
  assert.deepEqual(states, ['pending', 'saving', 'saved']);
});

test('file save coordinator supports non-text editor revisions', async () => {
  const calls: number[] = [];
  const coordinator = new FileSaveCoordinator<number>({
    initialRevision: 'sha256:base',
    persist: async (version) => {
      calls.push(version);
      return SAVED('sha256:next');
    },
    onSaved: () => {},
  });

  coordinator.change(1);
  coordinator.change(2);
  await coordinator.flush();
  assert.deepEqual(calls, [2]);
});

test('draft-aware controller guards and saves an editor value before blur', async () => {
  const calls: number[] = [];
  const unsaved: string[] = [];
  const coordinator = new FileSaveCoordinator<number>({
    initialRevision: 'sha256:base',
    persist: async (version) => {
      calls.push(version);
      return SAVED('sha256:next');
    },
    onSaved: () => {},
    onUnsavedDispose: (state) => unsaved.push(state.status),
  });
  const controller = new DraftAwareFileSaveController(coordinator);

  controller.stageDraft(() => coordinator.change(1));
  assert.deepEqual(controller.getState(), { status: 'pending' });
  assert.deepEqual(calls, []);

  await controller.flush();
  assert.deepEqual(calls, [1]);
  assert.deepEqual(controller.getState(), { status: 'saved' });
  controller.dispose();
  assert.deepEqual(unsaved, []);
});

test('draft-aware controller cancels Escape drafts without dirtying the file', async () => {
  const calls: number[] = [];
  const coordinator = new FileSaveCoordinator<number>({
    initialRevision: 'sha256:base',
    persist: async (version) => {
      calls.push(version);
      return SAVED('sha256:next');
    },
    onSaved: () => {},
  });
  const controller = new DraftAwareFileSaveController(coordinator);

  controller.stageDraft(() => coordinator.change(1));
  controller.cancelDraft();
  await controller.flush();

  assert.deepEqual(calls, []);
  assert.deepEqual(controller.getState(), { status: 'saved' });
});

test('draft-aware controller reports the latest unblurred value when disposed', () => {
  const calls: number[] = [];
  const unsaved: string[] = [];
  const coordinator = new FileSaveCoordinator<number>({
    initialRevision: 'sha256:base',
    persist: async (version) => {
      calls.push(version);
      return SAVED('sha256:next');
    },
    onSaved: () => {},
    onUnsavedDispose: (state) => unsaved.push(state.status),
  });
  const controller = new DraftAwareFileSaveController(coordinator);

  controller.stageDraft(() => coordinator.change(1));
  controller.stageDraft(() => coordinator.change(2));
  controller.dispose();

  assert.deepEqual(calls, []);
  assert.deepEqual(unsaved, ['pending']);
});

test('file save coordinator orders an edit made during an active save behind its new revision', async () => {
  const calls: Array<{ content: string; expectedRevision: string }> = [];
  const states: string[] = [];
  let finishFirstSave: ((result: WorkspaceFileWriteResult) => void) | undefined;
  const firstSave = new Promise<WorkspaceFileWriteResult>((resolve) => {
    finishFirstSave = resolve;
  });
  const coordinator = new FileSaveCoordinator({
    initialRevision: 'sha256:base',
    persist: async (content, expectedRevision) => {
      calls.push({ content, expectedRevision });
      if (calls.length === 1) return firstSave;
      return SAVED('sha256:second');
    },
    onStateChange: (state) => states.push(state.status),
    onSaved: () => {},
  });

  coordinator.change('first');
  const firstFlush = coordinator.flush();
  assert.deepEqual(calls, [{ content: 'first', expectedRevision: 'sha256:base' }]);

  coordinator.change('second');
  const secondFlush = coordinator.flush();
  finishFirstSave?.(SAVED('sha256:first'));
  await Promise.all([firstFlush, secondFlush]);

  assert.deepEqual(calls, [
    { content: 'first', expectedRevision: 'sha256:base' },
    { content: 'second', expectedRevision: 'sha256:first' },
  ]);
  assert.deepEqual(states, ['pending', 'saving', 'pending', 'saving', 'saved']);
  assert.deepEqual(coordinator.getState(), { status: 'saved' });
});

test('file save coordinator blocks on conflict until overwrite is explicit', async () => {
  const calls: Array<{ content: string; expectedRevision: string }> = [];
  let attempt = 0;
  const coordinator = new FileSaveCoordinator({
    initialRevision: 'sha256:base',
    persist: async (content, expectedRevision) => {
      calls.push({ content, expectedRevision });
      attempt += 1;
      return attempt === 1
        ? { status: 'conflict', path: 'file.ts', currentRevision: 'sha256:external' }
        : SAVED('sha256:overwritten');
    },
    onStateChange: () => {},
    onSaved: () => {},
  });

  coordinator.change('local edit');
  await coordinator.flush();
  assert.deepEqual(coordinator.getState(), {
    status: 'conflict',
    currentRevision: 'sha256:external',
  });

  coordinator.change('newer local edit');
  await coordinator.flush();
  assert.equal(calls.length, 1, 'conflicted autosaves stay blocked');

  await coordinator.overwriteConflict();
  assert.deepEqual(calls[1], {
    content: 'newer local edit',
    expectedRevision: 'sha256:external',
  });
  assert.deepEqual(coordinator.getState(), { status: 'saved' });
});

test('file save coordinator exposes errors and retries without losing content', async () => {
  let attempt = 0;
  const coordinator = new FileSaveCoordinator({
    initialRevision: 'sha256:base',
    persist: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('offline');
      return SAVED('sha256:retried');
    },
    onStateChange: () => {},
    onSaved: () => {},
  });

  coordinator.change('keep me');
  await coordinator.flush();
  assert.deepEqual(coordinator.getState(), { status: 'error', error: 'offline' });

  await coordinator.retry();
  assert.equal(attempt, 2);
  assert.deepEqual(coordinator.getState(), { status: 'saved' });
});

test('file save coordinator reports an unresolved conflict when its view is disposed', async () => {
  const unsaved: string[] = [];
  const coordinator = new FileSaveCoordinator({
    initialRevision: 'sha256:base',
    persist: async () => ({
      status: 'conflict',
      path: 'file.ts',
      currentRevision: 'sha256:external',
    }),
    onStateChange: () => {},
    onSaved: () => {},
    onUnsavedDispose: (state) => unsaved.push(state.status),
  });

  coordinator.change('local edit');
  await coordinator.flush();
  coordinator.dispose();

  assert.deepEqual(unsaved, ['conflict']);
});

test('file save coordinator never writes an unsaved buffer while its view is disposed', () => {
  const calls: string[] = [];
  const unsaved: string[] = [];
  const coordinator = new FileSaveCoordinator({
    initialRevision: 'sha256:base',
    persist: async (content) => {
      calls.push(content);
      return SAVED('sha256:next');
    },
    onStateChange: () => {},
    onSaved: () => {},
    onUnsavedDispose: (state) => unsaved.push(state.status),
  });

  coordinator.change('manual save required');
  coordinator.dispose();

  assert.deepEqual(calls, []);
  assert.deepEqual(unsaved, ['pending']);
});

test('confirmed discard abandons the buffer without reporting an unsaved disposal', () => {
  const calls: string[] = [];
  const unsaved: string[] = [];
  const coordinator = new FileSaveCoordinator({
    initialRevision: 'sha256:base',
    persist: async (content) => {
      calls.push(content);
      return SAVED('sha256:next');
    },
    onStateChange: () => {},
    onSaved: () => {},
    onUnsavedDispose: (state) => unsaved.push(state.status),
  });

  coordinator.change('discard me');
  coordinator.abandon();
  coordinator.dispose();

  assert.deepEqual(calls, []);
  assert.deepEqual(unsaved, []);
  assert.deepEqual(coordinator.getState(), { status: 'saved' });
});
