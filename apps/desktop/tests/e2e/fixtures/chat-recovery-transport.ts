import { ChatStreamManager, type ChatStreamManagerOptions } from 'cairnly-runtime-bindings/stream-manager';
import { DesktopStreamRegistry } from '../../../src/renderer/src/lib/desktop-stream-manager.ts';

// Only Socket.IO transport is replaced. Record conversion, the runtime registry,
// coalescing, keyed stores and the chat shell remain production implementations.
class FixtureTransport extends ChatStreamManager {
  url = '';
  constructor(callbacks: ChatStreamManagerOptions) { super(callbacks); }
  override async connect(url: string) { this.url = url; }
  override async openChat(chatId: string) {
    (window as any).chatRecovery.joins.push({ url: this.url, chatId });
  }
  override async submitPrompt(...args: Parameters<ChatStreamManager['submitPrompt']>): ReturnType<ChatStreamManager['submitPrompt']> {
    if (location.hash === '#pet-chat') {
      (window as any).chatRecovery.petEvents.push(`send:${args[2].llm_id}`);
      return { accepted: true, disposition: 'started' };
    }
    if (location.hash !== '#new-chat') return super.submitPrompt(...args);
    (window as any).chatRecovery.sentPrompts.push({ url: this.url, chatId: args[0], prompt: args[1] });
    const accepted = await (window as any).chatRecovery.promptAcceptance();
    return accepted ? { accepted: true, disposition: 'started' } : { accepted: false, error: 'Prompt rejected by fixture' };
  }
}

export const desktopStreamRegistry = new DesktopStreamRegistry({
  autoConnectRemote: false,
  createStreamManager: options => new FixtureTransport(options),
});
export const desktopStreamManager = desktopStreamRegistry;
export type { DesktopChatTarget } from '../../../src/renderer/src/lib/desktop-stream-manager.ts';
