import assert from 'node:assert/strict';
import test from 'node:test';

import type { ChatStreamManagerOptions } from 'cairnly-runtime-bindings/stream-manager';
import { DesktopStreamRegistry } from '../src/renderer/src/lib/desktop-stream-manager.ts';
const RUNTIME = 'http://127.0.0.1:47101';

type LoadedChat = { chat_id: string; title: string | null };

class FakeStreamManager {
  readonly updates: Array<[string, LoadedChat]> = [];

  constructor(
    readonly options: ChatStreamManagerOptions,
    private readonly chats: Record<string, LoadedChat>,
  ) {}

  async connect(): Promise<void> {}

  disconnect(): void {}

  getState(chatId: string): { chat: LoadedChat | null } {
    return { chat: this.chats[chatId] ?? null };
  }

  updateChat(chatId: string, chat: LoadedChat): void {
    this.updates.push([chatId, chat]);
  }
}

test('a title the runtime generated reaches an open chat and every chat list', () => {
  const managers: FakeStreamManager[] = [];
  const registry = new DesktopStreamRegistry({
    autoConnectRemote: false,
    createStreamManager: (options) => {
      const manager = new FakeStreamManager(options, {
        'chat-1': { chat_id: 'chat-1', title: 'Why does the nightly build fail on' },
        'chat-3': { chat_id: 'chat-3', title: 'Release planning' },
      });
      managers.push(manager);
      return manager as never;
    },
  });
  const received: unknown[] = [];
  registry.onChatTitleUpdated((event) => received.push(event));
  registry.setLocalRuntimeUrl(RUNTIME);

  const emit = managers[0]!.options.onChatTitleUpdated!;
  emit({ workspace_id: 'ws-1', chat_id: 'chat-1', title: 'Nightly build failures' });
  // A chat not loaded here only reaches the lists; an unchanged title changes nothing.
  emit({ workspace_id: 'ws-1', chat_id: 'chat-2', title: 'Quarterly report' });
  emit({ workspace_id: 'ws-1', chat_id: 'chat-3', title: 'Release planning' });

  assert.deepEqual(managers[0]!.updates, [
    ['chat-1', { chat_id: 'chat-1', title: 'Nightly build failures' }],
  ]);
  assert.deepEqual(received.map((event) => (event as { chat_id: string }).chat_id), ['chat-1', 'chat-2', 'chat-3']);
  assert.deepEqual(received[0], {
    workspace_id: 'ws-1',
    chat_id: 'chat-1',
    title: 'Nightly build failures',
    runtimeUrl: RUNTIME,
  });
  registry.disconnectAll();
});
