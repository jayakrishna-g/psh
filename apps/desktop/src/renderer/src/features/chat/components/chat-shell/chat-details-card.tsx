import { GitBranch, ArrowDownIcon, ArrowRightLeftIcon, ArrowUpIcon, CalendarClockIcon, ChevronRightIcon, EyeIcon, FileDiffIcon, FileTextIcon, GlobeIcon, LaptopIcon, LinkIcon, ServerIcon, SquareTerminalIcon } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import type { WorkspaceAppearance } from '@shared/workspace-appearance';
import { WorkspaceIcon } from '@/features/workspace/components/WorkspaceIcon';
import { useGitResource } from '@/features/git/hooks/use-git-resource';
import { useTasks } from '@/features/chat/hooks/use-stream-state';
import { isActiveTask, type ChatTask } from 'cairnly-runtime-bindings/structured';
import { SubagentAvatar } from '@/features/chat/components/subagent-avatar';
import { agentSeed, agentState } from '@/features/chat/lib/subagent-view';
import { useElapsed } from '@/features/chat/hooks/use-elapsed';
import { WorkspaceMrAction } from '@/features/mr-hub/components/WorkspaceMrAction';
import { MrOpenInGitlab } from '@/features/mr-hub/components/MrOpenInGitlab';
import { useArtifacts } from '@/features/artifact/artifact-queries';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';
import { DETAIL_ROW_ACTION_CLASS, DETAIL_ROW_CLASS, DETAIL_ROW_ICON_CLASS } from '@/ui/detail-row';
import { collectChatSources, sourceLabel } from '@/features/chat/lib/chat-sources';
import { getElectronAPI } from '@/lib/rpc';
import { cn } from '@/lib/utils';
import { CreateScheduledTaskModal } from '@/features/scheduled-tasks/components/CreateScheduledTaskModal';
import { quickSchedules } from '@/features/scheduled-tasks/lib/quick-schedules';
import { scheduleCreateError } from '@/features/scheduled-tasks/lib/create-error';
import { resolveValidLlmId, useStoreLlms } from '@/features/chat/hooks/use-llm-registry';
import { useDefaults } from '@/features/settings/lib/defaults-store';
import { nextRunLabel } from '@/features/scheduled-tasks/lib/schedule';
import { schedulesFromChat } from '@/features/scheduled-tasks/lib/chat-schedules';
import { notify } from '@/features/notifications/notification-toast';
import { deriveTitle } from '@/features/scheduled-tasks/lib/derive-title';
import { useCreateTask, useScheduledTasks } from '@/features/scheduled-tasks/use-scheduled-tasks';
import { DEFAULT_TASK_POSTURE, postureFields, type ScheduledTask } from '@/features/scheduled-tasks/types';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { OpenInMenu } from './open-in-menu';
import { ShareChatButton } from './share-chat-button';

/**
 * The project in the chat's top bar, as T3 Code names it: its icon and name.
 * It opens and closes the chat's details card.
 */
export function ProjectCrumb({
  label,
  appearance,
  detailsOpen,
  onToggleDetails,
}: {
  label: string;
  appearance: WorkspaceAppearance | null;
  detailsOpen: boolean;
  onToggleDetails?: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <button
      type="button"
      onClick={onToggleDetails}
      aria-pressed={detailsOpen}
      title={t('chat_details')}
      className="flex min-w-0 shrink items-center gap-1.5 rounded-md px-1.5 py-0.5 text-sm text-muted-foreground outline-hidden hover:bg-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
      data-project-crumb
    >
      <WorkspaceIcon appearance={appearance} className="size-3.5!" />
      <span className="min-w-0 truncate" data-project-crumb-label>{label}</span>
    </button>
  );
}

/** A raised glass, top right over the conversation. */
export const DETAILS_CARD_CLASS = 'cairnly-details-glass absolute right-3 top-3 z-20 flex max-h-[calc(100%-1.5rem)] w-70 flex-col overflow-y-auto rounded-3xl px-2 pb-2.5 pt-2';

type ChatDetailsCardProps = {
  workspaceId: string;
  chatId: string | null;
  isStreaming: boolean;
  messages: readonly StructuredMessage[];
  workspacePath: string | null;
  workspaceSsh: {
    host: string;
    user?: string;
    port?: number;
    configAlias?: string;
    remotePath: string;
  } | null;
  onReviewChanges?: () => void;
  onOpenTasks?: () => void;
  onOpenTask?: (taskId: string) => void;
  onOpenArtifact?: (artifactId: string) => void;
  onOpenUrl?: (url: string) => void;
  onHandOff?: () => void;
};

/**
 * The chat's details card, top right over the conversation: what is running
 * for it; where it runs, with the ways to leave it (an editor, sharing,
 * handing it off); its branch, with GitLab's create or go-to MR and the
 * uncommitted changes; what the chat made; and the
 * pages it drew on. A raised glass, so the conversation shows through,
 * blurred, as it scrolls beneath.
 */
export function ChatDetailsCard({
  workspaceId,
  chatId,
  isStreaming,
  messages,
  workspacePath,
  workspaceSsh,
  onReviewChanges,
  onOpenTasks,
  onOpenTask,
  onOpenArtifact,
  onOpenUrl,
  onHandOff,
}: ChatDetailsCardProps) {
  const { t } = useTranslation('chat');
  const { data: gitStatus } = useGitResource(workspaceId, 'status', true);
  const repo = gitStatus?.is_repo ? gitStatus : null;
  const changedFiles = repo?.files.length ?? 0;
  const additions = repo?.diffStats?.additions ?? 0;
  const deletions = repo?.diffStats?.deletions ?? 0;
  const ahead = repo?.ahead ?? 0;
  const behind = repo?.behind ?? 0;

  // Scheduling from here seeds the form exactly as `/schedule` does: this
  // chat's project, and the last thing asked in it. That is the whole point of
  // the entry -- you asked for something once, it worked, and now you want it
  // every morning -- so the two paths must agree rather than each invent a
  // seed. The form still opens on an empty schedule for you to pick.
  const scheduleRuntimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const [scheduleSeed, setScheduleSeed] = useState<Partial<ScheduledTask> | null>(null);
  /** An existing task opened for editing, rather than a new one being seeded. */
  const [scheduleEdit, setScheduleEdit] = useState<ScheduledTask | null>(null);
  const createScheduledTask = useCreateTask(scheduleRuntimeUrl ?? '');
  // Every task this chat produced, newest first -- a chat can have several,
  // and taking only the first left the rest invisible. See schedulesFromChat.
  const scheduledTasks = useScheduledTasks(scheduleRuntimeUrl ?? '');
  const chatSchedules = schedulesFromChat(scheduledTasks.data ?? [], chatId);
  // The same model the form would have preselected. Without it a task in a
  // project whose first chat is this one has nothing to inherit, and every
  // fire records "No model configured for this workspace yet" -- the form
  // refuses to submit in exactly that case, so the shortcut must not be the
  // one path that creates a task doomed to fail.
  const scheduleLlms = useStoreLlms(scheduleRuntimeUrl ?? '');
  const scheduleDefaults = useDefaults();
  const scheduleLlmId = useMemo(
    () => resolveValidLlmId(scheduleLlms.data ?? [], scheduleDefaults.llmId),
    [scheduleLlms.data, scheduleDefaults.llmId],
  );
  // Recomputed each time the menu opens, not once per mount: "Tonight" has to
  // mean tonight when it is read, and a card left open across midnight would
  // otherwise offer yesterday.
  const [quickOptions, setQuickOptions] = useState(() => quickSchedules());
  const lastAsk = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message.role !== 'user') continue;
      if (typeof message.content !== 'string') continue;
      const text = message.content.trim();
      if (text.length > 0) return text;
    }
    return null;
  }, [messages]);

  return (
    <div
      className={DETAILS_CARD_CLASS}
      data-chat-details-card
    >
      {/* Where the chat runs, and the ways to leave it: an editor, a shared
          link, another Space. */}
      <SpaceRow workspaceId={workspaceId} />
      <OpenInMenu path={workspacePath} ssh={workspaceSsh} variant="row" />
      {chatId && <ShareChatButton workspaceId={workspaceId} chatId={chatId} isStreaming={isStreaming} variant="row" />}
      {/* With the other ways of taking this chat somewhere else: this moves
          it onto a clock. Needs a project to schedule into and a runtime to ask, so it
          is absent rather than disabled where either is missing. */}
      {/* A row for each task this chat scheduled: which task, when it next
          runs, and a way into its form. Hiding the menu below while a task
          existed was meant to stop you making four copies of the same nightly
          task by clicking "Tonight" twice. It also hid the only way to the
          second task the agent had already made, and the rows do that job
          better: you can see what is scheduled before you add to it. */}
      {chatId && workspaceId && scheduleRuntimeUrl &&
        chatSchedules.map((task) => (
          <DetailRow
            key={task.id}
            icon={<CalendarClockIcon size="1em" />}
            onClick={() => setScheduleEdit(task)}
            data-chat-details-scheduled
            trailing={
              <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                {nextRunLabel(task.next_run_at).text}
              </span>
            }
          >
            {t('scheduled_task_row', { title: task.title })}
          </DetailRow>
        ))}
      {chatId && workspaceId && scheduleRuntimeUrl && (
        <DropdownMenu
          onOpenChange={(open) => {
            if (open) setQuickOptions(quickSchedules());
          }}
        >
          <DropdownMenuTrigger
            render={
              <button type="button" className={DETAIL_ROW_ACTION_CLASS} data-chat-details-schedule />
            }
          >
            <span aria-hidden className={cn(DETAIL_ROW_ICON_CLASS, 'flex items-center justify-center text-muted-foreground [&>svg]:size-4')}>
              <CalendarClockIcon size="1em" />
            </span>
            <span className="min-w-0 flex-1 truncate text-left">{t('schedule_from_chat')}</span>
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[14rem]">
            <DropdownMenuLabel className="text-xs uppercase tracking-wide text-muted-foreground/70">
              {t('schedule_run_later')}
            </DropdownMenuLabel>
            {/* The time rides on the right so the label can stay plain
                English. "Tonight" is the choice; 22:00 is what it commits to,
                and nobody should have to open the form to find that out. */}
            {quickOptions.map((option) => (
              <DropdownMenuItem
                key={option.id}
                className="gap-2"
                disabled={createScheduledTask.isPending}
                data-chat-details-schedule-quick={option.id}
                onClick={() => {
                  if (!lastAsk) {
                    // Nothing to run yet, so there is no shortcut to take --
                    // the form is the only place the instructions can come
                    // from.
                    setScheduleSeed({ workspace_id: workspaceId, source_chat_id: chatId });
                    return;
                  }
                  // One click is the whole interaction, so it has to say what
                  // happened. Silence here looks exactly like success: the menu
                  // closes either way, and a task that was never created is one
                  // nobody goes looking for.
                  if (!scheduleLlmId) {
                    // Nothing resolves, so hand over to the form and let its
                    // own guard explain it rather than create a dead task.
                    setScheduleSeed({
                      workspace_id: workspaceId,
                      prompt: lastAsk,
                      source_chat_id: chatId,
                    });
                    return;
                  }
                  createScheduledTask.mutate(
                    {
                      workspace_id: workspaceId,
                      source_chat_id: chatId,
                      title: deriveTitle(lastAsk) || 'Scheduled chat',
                      prompt: lastAsk,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      llm_id: scheduleLlmId,
                      ...postureFields(DEFAULT_TASK_POSTURE),
                      ...option.fields,
                    },
                    {
                      onSuccess: (task) => {
                        const next = nextRunLabel(task.next_run_at).text;
                        notify.success(
                          next === '—'
                            ? t('scheduled_toast', { title: task.title })
                            : t('scheduled_toast_when', { title: task.title, when: next }),
                        );
                      },
                      onError: (err) => notify.danger(scheduleCreateError(err)),
                    },
                  );
                }}
              >
                <span className="flex-1">{option.label}</span>
                <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                  {option.hint}
                </span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            {/* Everything the shortcuts cannot say: another time, another
                project, a different posture or model. */}
            <DropdownMenuItem
              className="gap-2"
              data-chat-details-schedule-custom
              onClick={() =>
                setScheduleSeed({
                  workspace_id: workspaceId,
                  source_chat_id: chatId,
                  ...(lastAsk ? { prompt: lastAsk } : {}),
                })
              }
            >
              <CalendarClockIcon className="h-3.5 w-3.5" />
              <span>{t('schedule_pick_a_time')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {onHandOff && (
        <DetailRow icon={<ArrowRightLeftIcon size="1em" />} onClick={isStreaming ? undefined : onHandOff} disabled={isStreaming} data-chat-details-handoff>
          {t('handoff_menu')}
        </DetailRow>
      )}

      {repo && (
        <>
          <SectionSeparator />
          <DetailRow
            icon={<GitBranch />}
            onClick={onReviewChanges}
            title={repo.branch ?? undefined}
            trailing={(ahead > 0 || behind > 0) ? (
              <span className="flex items-center gap-1.5 text-muted-foreground">
                {ahead > 0 && <span className="inline-flex items-center"><ArrowUpIcon aria-hidden className="size-3" />{ahead}</span>}
                {behind > 0 && <span className="inline-flex items-center"><ArrowDownIcon aria-hidden className="size-3" />{behind}</span>}
              </span>
            ) : null}
            data-chat-details-branch
          >
            {repo.branch ?? t('chat_details_detached')}
          </DetailRow>
          {/* GitLab beside the branch: an MR's own chat opens it there, and
              the branch's MR is created or opened. */}
          {chatId && <MrOpenInGitlab workspaceId={workspaceId} chatId={chatId} variant="row" />}
          <WorkspaceMrAction workspaceId={workspaceId} variant="row" />
          <DetailRow
            icon={<FileDiffIcon size="1em" />}
            onClick={changedFiles > 0 ? onReviewChanges : undefined}
            trailing={changedFiles > 0 ? (
              <span className="flex items-center gap-1.5 text-sm tabular-nums">
                <span className="text-success-foreground">+{additions.toLocaleString()}</span>
                <span className="text-destructive-foreground">−{deletions.toLocaleString()}</span>
              </span>
            ) : (
              <span className="text-muted-foreground">{t('chat_details_clean')}</span>
            )}
            data-chat-details-changes
          >
            {t('chat_details_changes')}
          </DetailRow>
        </>
      )}

      <TasksSection workspaceId={workspaceId} chatId={chatId} onOpenTasks={onOpenTasks} onOpenTask={onOpenTask} />

      <OutputRows workspaceId={workspaceId} chatId={chatId} onOpenArtifact={onOpenArtifact} />

      <SourceRows messages={messages} onOpenUrl={onOpenUrl} />

      {/* The card is an absolutely-positioned overlay, so the form has to be
          a sibling of its rows rather than nested in one -- the modal portals
          out either way, but mounting it here keeps it alive while the row
          that opened it re-renders. */}
      {scheduleEdit && scheduleRuntimeUrl && (
        <CreateScheduledTaskModal
          runtimeUrl={scheduleRuntimeUrl}
          task={scheduleEdit}
          onClose={() => setScheduleEdit(null)}
        />
      )}
      {scheduleSeed && scheduleRuntimeUrl && (
        <CreateScheduledTaskModal
          runtimeUrl={scheduleRuntimeUrl}
          prefill={scheduleSeed}
          onClose={() => setScheduleSeed(null)}
        />
      )}
    </div>
  );
}

/** Rows for running work, then the few most recent that finished, before "View all". */
const RUNNING_ROWS = 6;
const FINISHED_ROWS = 3;

/**
 * What the chat has going: its subagents and background terminals, running
 * ones first and then the latest to finish. Each row opens that task in the
 * Tasks panel; the rest are a click away under "View all".
 */
function TasksSection({
  workspaceId,
  chatId,
  onOpenTasks,
  onOpenTask,
}: {
  workspaceId: string;
  chatId: string | null;
  onOpenTasks?: () => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const { t } = useTranslation('chat');
  const tasks = useTasks(workspaceId, chatId);
  const { active, finished } = useMemo(() => {
    const running = tasks.filter(isActiveTask);
    const done = tasks
      .filter((task) => !isActiveTask(task))
      .sort((a, b) => taskFinishedAt(b) - taskFinishedAt(a));
    return { active: running, finished: done };
  }, [tasks]);
  if (tasks.length === 0) return null;
  const shownActive = active.slice(0, RUNNING_ROWS);
  const shownFinished = finished.slice(0, FINISHED_ROWS);
  const hidden = tasks.length - shownActive.length - shownFinished.length;
  const open = (task: ChatTask) => (onOpenTask ? () => onOpenTask(task.taskId) : onOpenTasks);
  return (
    <>
      <SectionSeparator />
      <SectionHeading data-chat-details-tasks>{t('chat_details_tasks')}</SectionHeading>
      {shownActive.map((task) => <TaskRow key={`${task.kind}:${task.taskId}`} task={task} onClick={open(task)} />)}
      {shownFinished.map((task) => <TaskRow key={`${task.kind}:${task.taskId}`} task={task} onClick={open(task)} muted />)}
      {hidden > 0 && (
        <DetailRow icon={null} onClick={onOpenTasks} muted data-chat-details-tasks-all>
          {t('chat_details_view_all')} · {tasks.length}
        </DetailRow>
      )}
    </>
  );
}

function taskFinishedAt(task: ChatTask): number {
  return task.subagent?.completedAt
    ?? (task.shell?.ended_at != null ? task.shell.ended_at * 1000 : task.startedAt);
}

/** One subagent (its own avatar) or background terminal: what it is, how long, how it ended. */
function TaskRow({ task, onClick, muted = false }: { task: ChatTask; onClick?: (() => void) | undefined; muted?: boolean }) {
  const { t } = useTranslation('chat');
  const running = isActiveTask(task);
  const startedSeconds = task.shell?.started_at ?? (task.startedAt ? task.startedAt / 1000 : null);
  const endedSeconds = task.shell?.ended_at ?? (task.subagent?.completedAt ? task.subagent.completedAt / 1000 : null);
  const elapsed = useElapsed(startedSeconds, endedSeconds, running);
  const stopped = task.status === 'cancelled' || task.status === 'stopped';
  const failed = task.status === 'failed';
  const trailing = (
    <span className="flex shrink-0 items-center gap-1.5 tabular-nums text-muted-foreground">
      {failed && <span className="text-destructive">{t('task_monitor_status_failed')}</span>}
      {stopped && <span>{t('execute_background_stopped')}</span>}
      {task.monitored && running && <EyeIcon aria-hidden className="size-3.5" />}
      {elapsed}
    </span>
  );
  return (
    <DetailRow
      icon={task.subagent ? <SubagentAvatar seed={agentSeed(task.subagent)} state={agentState(task.subagent, null)} /> : <SquareTerminalIcon size="1em" />}
      onClick={onClick}
      title={task.description}
      muted={muted}
      trailing={trailing}
      data-chat-details-task={task.kind}
    >
      {task.kind === 'shell' ? <span className="font-mono text-xs">{task.description}</span> : task.description}
    </DetailRow>
  );
}

/** The Space the chat runs on: this computer, or an SSH host. */
function SpaceRow({ workspaceId }: { workspaceId: string }) {
  const { spaces } = useActiveSpace();
  const space = spaces.find((candidate) => candidate.workspaceIds.includes(workspaceId));
  if (!space) return null;
  return (
    <DetailRow icon={space.kind === 'ssh' ? <ServerIcon size="1em" /> : <LaptopIcon size="1em" />} title={space.name} data-chat-details-space>
      {space.name}
    </DetailRow>
  );
}

/** What this chat made, newest first, under its own heading; nothing at all until it has made something. */
function OutputRows({
  workspaceId,
  chatId,
  onOpenArtifact,
}: {
  workspaceId: string;
  chatId: string | null;
  onOpenArtifact?: (artifactId: string) => void;
}) {
  const { t } = useTranslation('chat');
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const { data } = useArtifacts(runtimeUrl, workspaceId, Boolean(chatId));
  const outputs = useMemo(
    () => (data ?? []).filter((artifact) => artifact.chat_id === chatId && artifact.exists).slice(0, 5),
    [chatId, data],
  );
  if (outputs.length === 0) return null;
  return (
    <>
      <SectionSeparator />
      <SectionHeading>{t('chat_details_outputs')}</SectionHeading>
      {outputs.map((artifact) => (
        <DetailRow
          key={artifact.artifact_id}
          icon={artifact.kind === 'html' && !artifact.report ? <GlobeIcon size="1em" /> : <FileTextIcon size="1em" />}
          onClick={onOpenArtifact ? () => onOpenArtifact(artifact.artifact_id) : undefined}
          data-chat-details-output
        >
          {artifact.title}
        </DetailRow>
      ))}
    </>
  );
}

/** The pages this chat drew on: three, and the rest a click away. */
function SourceRows({
  messages,
  onOpenUrl,
}: {
  messages: readonly StructuredMessage[];
  onOpenUrl?: (url: string) => void;
}) {
  const { t } = useTranslation('chat');
  const [showAll, setShowAll] = useState(false);
  const sources = useMemo(() => collectChatSources(messages), [messages]);
  if (sources.length === 0) return null;
  const open = onOpenUrl ?? ((url: string) => void getElectronAPI().openExternalUrl(url));
  return (
    <>
      <SectionSeparator />
      <SectionHeading data-chat-details-sources>{t('chat_details_sources')}</SectionHeading>
      {(showAll ? sources : sources.slice(0, 3)).map((url) => (
        <DetailRow key={url} icon={<LinkIcon size="1em" />} onClick={() => open(url)} title={url} muted chevron={false} data-chat-details-source>
          {sourceLabel(url)}
        </DetailRow>
      ))}
      {sources.length > 3 && (
        <button
          type="button"
          onClick={() => setShowAll((value) => !value)}
          className="cairnly-detail-row flex h-8 w-full items-center rounded-lg pl-9 pr-2.5 text-left text-muted-foreground outline-hidden"
          data-chat-details-sources-toggle
        >
          {showAll ? t('chat_details_show_less') : t('chat_details_view_all')}
        </button>
      )}
    </>
  );
}

export function SectionHeading({
  children,
  action,
  ...rest
}: {
  children: ReactNode;
  action?: ReactNode;
} & Record<`data-${string}`, boolean | string | undefined>) {
  return (
    <div className="mb-1 flex min-h-8 min-w-0 items-center gap-2 px-1.5 text-2xs font-medium text-muted-foreground" {...rest}>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {action}
    </div>
  );
}

/** A row of the card: an icon, its label, and what trails it; a button when it acts. */
export function DetailRow({
  icon,
  children,
  trailing,
  onClick,
  title,
  disabled,
  muted = false,
  chevron = true,
  ...rest
}: {
  icon: ReactNode;
  children: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
  title?: string;
  disabled?: boolean;
  /** Quieter text: other chats and sources, where the card's own rows lead. */
  muted?: boolean;
  chevron?: boolean;
} & Record<`data-${string}`, boolean | string | undefined>) {
  const body = (
    <>
      <span aria-hidden className={cn(DETAIL_ROW_ICON_CLASS, 'flex items-center justify-center text-muted-foreground [&>svg]:size-4')}>
        {icon}
      </span>
      <span className={cn('min-w-0 flex-1 truncate', muted && 'text-muted-foreground')}>{children}</span>
      {trailing && <span className="flex shrink-0 items-center gap-2 text-xs">{trailing}</span>}
      {onClick && chevron && <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
    </>
  );
  return onClick || disabled ? (
    <button type="button" onClick={onClick} disabled={disabled} title={title} className={DETAIL_ROW_ACTION_CLASS} {...rest}>
      {body}
    </button>
  ) : (
    <div className={DETAIL_ROW_CLASS} title={title} {...rest}>{body}</div>
  );
}

export function SectionSeparator() {
  // T3 Code's section edge: a hairline across the card, 10px under the rows above and 8px over the next.
  return <div role="separator" className="-mx-2 mb-2 mt-2.5 h-px shrink-0 bg-border/65" />;
}
