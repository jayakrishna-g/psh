/**
 * StreamManager — tracks AbortControllers for active chat streams.
 *
 * Shared by VS Code extension, desktop client, and any other TypeScript client
 * that needs to manage concurrent chat streams with cancellation support.
 */
export class StreamManager {
  private readonly activeStreams = new Map<string, AbortController>();

  startStream(chatId: string): AbortController {
    const controller = new AbortController();
    this.activeStreams.set(chatId, controller);
    return controller;
  }

  stopStream(chatId?: string): void {
    if (chatId) {
      const controller = this.activeStreams.get(chatId);
      if (controller) {
        controller.abort();
        this.activeStreams.delete(chatId);
      }
    } else {
      for (const controller of this.activeStreams.values()) {
        controller.abort();
      }
      this.activeStreams.clear();
    }
  }

  endStream(chatId: string): void {
    this.activeStreams.delete(chatId);
  }

  isBusy(): boolean {
    return this.activeStreams.size > 0;
  }

  getActiveStreamChatIds(): string[] {
    return Array.from(this.activeStreams.keys());
  }
}
