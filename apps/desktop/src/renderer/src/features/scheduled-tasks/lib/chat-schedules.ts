/**
 * The scheduled tasks a chat produced, for the chat details card's rows.
 *
 * A chat can produce more than one. The agent's scheduler tool creates a task
 * whenever it is asked, and the card's own quick schedules never stopped at
 * one either. The card used to take the first match out of a newest-first
 * list, so a second task had no row and no way into its form: invisible from
 * the conversation that made it, and reachable only from the Scheduled Tasks
 * page.
 *
 * Keyed on the id the task was created with, not its title: titles are
 * editable and nothing rewrites the chats or tasks already made.
 */
import type { ScheduledTask } from '@/features/scheduled-tasks/types';

export function schedulesFromChat(
  tasks: readonly ScheduledTask[],
  chatId: string | null | undefined,
): ScheduledTask[] {
  // No chat means no rows rather than every unowned task: the card is
  // rendered before a conversation exists.
  if (!chatId) return [];
  // The store's order is kept, so the newest task a chat made reads first.
  return tasks.filter((task) => task.source_chat_id === chatId);
}
