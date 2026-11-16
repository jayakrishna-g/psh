/**
 * The New Chat page's search params: what the chat is for when it starts
 * from an artifact (`artifact-intent.ts`), and words to start the composer
 * with. Both optional; anything else is dropped.
 */

export type NewChatSearch = {
  artifact?: string;
  prompt?: string;
};

export function newChatSearch(search: Record<string, unknown>): NewChatSearch {
  return {
    artifact: typeof search.artifact === 'string' ? search.artifact : undefined,
    prompt: typeof search.prompt === 'string' && search.prompt.trim() ? search.prompt : undefined,
  };
}
