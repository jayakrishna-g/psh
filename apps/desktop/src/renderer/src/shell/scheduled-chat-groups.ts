/**
 * Reading the title the scheduler writes for a run chat.
 *
 * Runs are listed beside ordinary chats in the sidebar; this is what turns
 * ``[Scheduled] <task> · <HH:MM>`` into the task name a row should show. That
 * format is generated in exactly one place (SchedulerService._run_chat_turn),
 * which is why it is safe to parse; anything that does not match is left alone
 * as an ordinary chat.
 *
 * Runs used to fold into an expandable group per task. That is gone — see the
 * commit that flattened it if the sidebar ever needs it back.
 */

const SCHEDULED_PREFIX = '[Scheduled] ';
/** Older runs carried a full "— YYYY-MM-DD HH:MM" suffix. */
const LEGACY_SUFFIX = / — \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

export type ScheduledChatParts = {
  /** The task's title — what the group row shows. */
  taskTitle: string;
  /** The run's clock time, or null for a legacy/untimed title. */
  runLabel: string | null;
};

export function parseScheduledChatTitle(title: string): ScheduledChatParts | null {
  if (!title.startsWith(SCHEDULED_PREFIX)) return null;
  const body = title.slice(SCHEDULED_PREFIX.length).replace(LEGACY_SUFFIX, '');
  // The separator also appears inside task titles, so split on the last one
  // and only treat the tail as a run label when it looks like a clock.
  const at = body.lastIndexOf(' · ');
  if (at === -1) return { taskTitle: body.trim(), runLabel: null };
  const tail = body.slice(at + 3).trim();
  if (!/^\d{1,2}:\d{2}$/.test(tail)) return { taskTitle: body.trim(), runLabel: null };
  return { taskTitle: body.slice(0, at).trim(), runLabel: tail };
}
