import assert from 'node:assert/strict';
import test from 'node:test';

const calls: Array<[string, string, unknown]> = [];
let failLocal = false;
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    electronAPI: {
      updateLocalWorkspace: async (id: string, patch: unknown) => {
        if (failLocal) throw new Error('disk full');
        calls.push(['local', id, patch]);
      },
      updateRemoteWorkspace: async (id: string, patch: unknown) => {
        calls.push(['remote', id, patch]);
      },
    },
  },
});
const { applyNewWorkspaceAppearance, hasCustomAppearance } = await import(
  '../src/renderer/src/features/workspace/lib/new-workspace-appearance.ts'
);

test('a new project gets the look picked while adding it', async () => {
  calls.length = 0;
  await applyNewWorkspaceAppearance('local', 'ws-1', {});
  assert.deepEqual(calls, [], 'the default look needs no update');
  assert.equal(hasCustomAppearance({}), false);

  await applyNewWorkspaceAppearance('local', 'ws-1', { icon: 'rocket', color: 'blue' });
  await applyNewWorkspaceAppearance('remote', 'ssh-1', { color: 'green' });
  assert.deepEqual(calls, [
    ['local', 'ws-1', { appearance: { icon: 'rocket', color: 'blue' } }],
    ['remote', 'ssh-1', { appearance: { color: 'green' } }],
  ]);
});

test('a failed look update never undoes the created project', async () => {
  failLocal = true;
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    await assert.doesNotReject(applyNewWorkspaceAppearance('local', 'ws-2', { icon: 'rocket' }));
  } finally {
    console.warn = warn;
    failLocal = false;
  }
  assert.equal(warnings.length, 1);
});
