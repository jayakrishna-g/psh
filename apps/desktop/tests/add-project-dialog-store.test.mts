import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

import {
  openAddProjectDialog,
  useAddProjectDialog,
} from '../src/renderer/src/features/workspace/add-project-dialog-store.ts';

beforeEach(() => {
  useAddProjectDialog.setState({ open: false, step: 'workspace', spaceId: null });
});

test('opening without a step starts at the list of ways to add a project', () => {
  openAddProjectDialog();
  assert.deepEqual(
    (({ open, step, spaceId }) => ({ open, step, spaceId }))(useAddProjectDialog.getState()),
    { open: true, step: 'workspace', spaceId: null },
  );
});

test('entry points can open straight into a flow', () => {
  openAddProjectDialog('gitlab');
  assert.equal(useAddProjectDialog.getState().step, 'gitlab');

  openAddProjectDialog('ssh', 'remote-space');
  assert.equal(useAddProjectDialog.getState().step, 'ssh');
  assert.equal(useAddProjectDialog.getState().spaceId, 'remote-space');
});

test('reopening forgets the previous flow and its Space', () => {
  openAddProjectDialog('ssh', 'remote-space');
  useAddProjectDialog.getState().close();
  assert.equal(useAddProjectDialog.getState().open, false);

  openAddProjectDialog();
  assert.equal(useAddProjectDialog.getState().step, 'workspace');
  assert.equal(useAddProjectDialog.getState().spaceId, null);
});

test('moving between steps keeps the Space unless a new one is given', () => {
  openAddProjectDialog('ssh', 'remote-space');
  const { setStep } = useAddProjectDialog.getState();

  setStep('workspace');
  assert.equal(useAddProjectDialog.getState().spaceId, 'remote-space');

  setStep('ssh', 'other-space');
  assert.equal(useAddProjectDialog.getState().spaceId, 'other-space');

  setStep('workspace', null);
  assert.equal(useAddProjectDialog.getState().spaceId, null);
  assert.equal(useAddProjectDialog.getState().open, true, 'changing steps never closes the dialog');
});
