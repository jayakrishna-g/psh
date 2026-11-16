import { Fzf } from 'fzf';
import type { ChatEntry } from '@/features/chat/lib/chat-entries';

export type PaletteMode = 'all' | 'chats' | 'commands' | 'files' | 'line';

export function parsePaletteQuery(query: string): {
  mode: PaletteMode;
  search: string;
  line?: number;
  column?: number;
} {
  const value = query.trimStart();
  if (value.startsWith('>'))
    return { mode: 'commands', search: value.slice(1).trim() };
  if (value.startsWith('@'))
    return { mode: 'chats', search: value.slice(1).trim() };
  if (value.startsWith(':')) {
    const match = /^:(\d+)(?::(\d+))?$/.exec(value);
    return {
      mode: 'line',
      search: '',
      ...(match && Number(match[1]) > 0 && (!match[2] || Number(match[2]) > 0)
        ? { line: Number(match[1]), column: Number(match[2] ?? 1) }
        : {}),
    };
  }
  return {
    mode: value.startsWith('/') ? 'files' : 'all',
    search: value.replace(/^\//, '').trim(),
  };
}

export function parseFileQuery(query: string): {
  search: string;
  line?: number;
  column?: number;
} {
  const match = /^(.*?):([1-9]\d*)(?::([1-9]\d*))?$/.exec(query);
  return match
    ? {
        search: match[1],
        line: Number(match[2]),
        column: Number(match[3] ?? 1),
      }
    : { search: query };
}

export function searchPaletteFiles(
  paths: string[],
  query: string,
  recent: string[] = [],
  limit = 30,
): string[] {
  if (query)
    return new Fzf(paths, { limit }).find(query).map(({ item }) => item);
  const available = new Set(paths);
  return [
    ...new Set([...recent.filter((path) => available.has(path)), ...paths]),
  ].slice(0, limit);
}

/** Chats by title or project; without a query, in the order given (recent first). */
export function searchPaletteChats(
  chats: readonly ChatEntry[],
  query: string,
  limit = 30,
): ChatEntry[] {
  if (!query) return chats.slice(0, limit);
  return new Fzf(chats, {
    limit,
    selector: (chat) => `${chat.title} ${chat.workspaceLabel ?? ''}`,
  })
    .find(query)
    .map(({ item }) => item);
}
