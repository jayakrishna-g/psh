import assert from 'node:assert/strict';
import test from 'node:test';

import { registerActivePanelSync } from '../src/renderer/src/chat-dock/active-panel-sync.ts';

test('active panel sync subscribes before synchronizing the current panel', () => {
  type Panel = { id: string };
  let listener: ((panel: Panel | undefined) => void) | null = null;
  let disposed = false;
  const observed: Array<string | null> = [];
  const source = {
    activePanel: { id: 'initial-chat' } as Panel | undefined,
    onDidActivePanelChange(next: (panel: Panel | undefined) => void) {
      listener = next;
      return { dispose: () => { disposed = true; } };
    },
  };

  const dispose = registerActivePanelSync(source, (panel) => {
    observed.push(panel?.id ?? null);
  });

  assert.deepEqual(observed, ['initial-chat']);
  assert.ok(listener);
  (listener as (panel: Panel | undefined) => void)({ id: 'next-chat' });
  assert.deepEqual(observed, ['initial-chat', 'next-chat']);

  dispose();
  assert.equal(disposed, true);
});
