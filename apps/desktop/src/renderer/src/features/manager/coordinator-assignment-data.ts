import type { ContentPart } from 'cairnly-runtime-bindings/structured';
import { isManagerChat, parseChatDeepLink } from '../../../../shared/chat-route';
import { managerUserMessage } from './manager-message-data';

const TARGET_TOOLS = new Set(['manager_create_chat', 'manager_send_message', 'manager_read_chat',
  'manager_update_chat', 'manager_stop_chat', 'manager_restore_chat']);

function record(text: string | undefined): Record<string, unknown> | null {
  if (!text || text.length > 300_000) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/** Only this reply's references and successful targets, never an entire search result. */
export function coordinatorChatIds(parts: readonly ContentPart[], fallback: string): string[] {
  const ids = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
      && !isManagerChat(value) && ids.size < 50) ids.add(value);
  };
  const links = (text: string) => {
    for (const match of text.matchAll(/cairnly:\/\/workspace\/[^\s<>)]+/g)) add(parseChatDeepLink(match[0])?.chatId);
  };
  for (const part of parts) {
    const published = managerUserMessage(part);
    if (published) links(published.content);
    if (part.type === 'text') links(part.content);
    if (part.type === 'tool_call' && part.state === 'completed' && TARGET_TOOLS.has(part.name)
      && !('isError' in part && part.isError)) {
      add(record(part.args)?.chat_id);
      add(record(part.output)?.chat_id);
    }
  }
  if (!parts.some(part => part.type === 'text')) links(fallback);
  return [...ids];
}

export type WorkerActivity = {
  state: string;
  activity: 'attention' | 'working' | 'other';
  queued_prompt_count: number;
  background_running_count: number;
  task_monitors?: Array<{ listening: boolean; description: string | null; pending_event: string | null }>;
};

export function assignmentStatus(worker: WorkerActivity) {
  if (worker.activity === 'attention') return /failed|error/.test(worker.state) ? 'attention' : 'input';
  if (worker.activity === 'working' && ['preparing', 'streaming', 'persisting'].includes(worker.state)) return 'running';
  const monitors = worker.task_monitors?.filter(item => item.listening) ?? [];
  if (monitors.some(item => item.pending_event)) return 'resuming';
  if (monitors.length) {
    const description = monitors.map(item => item.description ?? '').join(' ').toLowerCase();
    if (/\bci\b|pipeline|持续集成/.test(description)) return 'ci';
    if (/\b(?:tests?|pytest|vitest|jest)\b|测试/.test(description)) return 'tests';
    return 'waiting';
  }
  if (worker.background_running_count) return 'background';
  if (worker.queued_prompt_count) return 'queued';
  return 'idle';
}
