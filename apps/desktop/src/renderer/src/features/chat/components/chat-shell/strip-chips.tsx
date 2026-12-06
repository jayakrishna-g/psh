import { useTranslation } from 'react-i18next';
import type { ChatTask } from 'cairnly-runtime-bindings/structured';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/ui/hover-card';
import { cn } from '@/lib/utils';
import { openTaskInPane } from '@/chat-dock/dock-actions';
import { terminalState, terminalTitle } from '@/features/chat/lib/task-chips';
import { TerminalGlyph, WatchGlyph } from '../task-glyphs';
import { TerminalCard, WatchCard } from './strip-cards';

/** The chips the strip shows before "+N". */
const STRIP_CHIPS = 4;

type Chip = { kind: 'terminal' | 'watch'; task: ChatTask };

/**
 * The running background terminals, and any watch with nothing of its own to
 * show, as chips in the faces' ring. Hover one for its card (what it is, how
 * long, what it last said, Stop); click it to open it in the Tasks panel.
 */
export function TaskChips({
  terminals,
  watches,
  watchedIds,
  workspaceId,
  chatId,
  paneId,
}: {
  terminals: readonly ChatTask[];
  watches: readonly ChatTask[];
  watchedIds: ReadonlySet<string>;
  workspaceId: string;
  chatId: string;
  paneId?: string;
}) {
  const { t } = useTranslation('chat');
  const chips: Chip[] = [
    ...terminals.map((task): Chip => ({ kind: 'terminal', task })),
    ...watches.map((task): Chip => ({ kind: 'watch', task })),
  ];
  const shown = chips.slice(0, STRIP_CHIPS);
  const hidden = chips.length - shown.length;
  return (
    <span className="flex shrink-0 items-center pl-1" data-agents-chips>
      {shown.map(({ kind, task }, index) => (
        <HoverCard key={`${kind}:${task.taskId}`} openDelay={120} closeDelay={60}>
          <HoverCardTrigger
            render={
              <button
                type="button"
                aria-label={kind === 'terminal' ? terminalTitle(task) || t('tasks_kind_terminal') : task.description || t('tasks_monitoring')}
                className={cn(
                  'relative rounded-full bg-background focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
                  index > 0 && '-ml-1',
                )}
                style={{ zIndex: shown.length - index }}
                onClick={paneId ? () => openTaskInPane(paneId, task.taskId) : undefined}
                data-agents-chip={task.taskId}
                data-agents-chip-kind={kind}
              />
            }
          >
            {kind === 'terminal'
              ? <TerminalGlyph state={terminalState(task)} watched={watchedIds.has(task.taskId)} />
              : <WatchGlyph />}
          </HoverCardTrigger>
          <HoverCardContent side="top" align="start" className="w-72 p-3">
            {kind === 'terminal'
              ? <TerminalCard task={task} watched={watchedIds.has(task.taskId)} workspaceId={workspaceId} chatId={chatId} paneId={paneId} />
              : <WatchCard task={task} workspaceId={workspaceId} chatId={chatId} paneId={paneId} />}
          </HoverCardContent>
        </HoverCard>
      ))}
      {hidden > 0 && <span className="ml-1.5 tabular-nums text-muted-foreground/70">+{hidden}</span>}
    </span>
  );
}
