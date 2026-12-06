import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUpRightIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { CodeSurface } from '@/ui/code-surface';
import { CommandOutput } from '@/features/terminal/components/CommandOutput';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { useRenderTrace } from '@/lib/render-trace';
import { formatToolLabel } from 'cairnly-runtime-bindings/tool-labels';
import { useToolLabelLocale } from '@/features/chat/hooks/use-tool-label-locale';
import { useBackgroundTaskById, useForegroundExecByToolCall, useInterruptedTaskByToolCall } from '@/features/chat/hooks/use-stream-state';
import { openTaskInPane } from '@/chat-dock/dock-actions';
import { cn } from '@/lib/utils';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { ToolRow } from './tool-ui/tool-row';
import { ToolRowMeta } from './tool-ui/tool-row-meta';
import { buildToolRowModel } from './tool-ui/tool-row-model';
import { lastOutputLine, stripCommandResultHeader } from './tool-ui/tool-kind';
import {
  BACKGROUND_CONTROL_DELAY_MS,
  backgroundCountdownSeconds,
  executeBackgroundStatus,
  type ExecuteBackgroundStatus,
} from './tool-ui/execute-background-status';
import { SendToBackgroundButton, useBackgroundRequest, useLiveSince, useTickingNow } from './tool-ui/background-handoff';

type Props = {
  workspaceId: string;
  chatId: string;
  /** Tool-call id — correlates the live `execute_output` stream. */
  id: string;
  /** JSON tool args; the `command` field is shown, never the raw JSON. */
  args: string;
  state: 'started' | 'running' | 'completed' | 'error' | 'aborted';
  /** Final tool result output, once the call completes. */
  output?: string;
  shellId?: string;
  /** Auto mode is checking the command before it runs. */
  reviewing?: boolean;
  /** Pane whose Background tasks panel a handed-off command opens in. */
  paneId?: string;
};

/**
 * What a running foreground command offers beyond its label: the live output,
 * and the way to send it to the background. Shared by the command's own row
 * and by the collapsed group header that shows it while it runs.
 */
export function useExecuteLive({
  workspaceId,
  chatId,
  id,
  state,
  shellId,
}: {
  workspaceId: string;
  chatId: string;
  id: string;
  state: Props['state'];
  shellId?: string;
}) {
  const exec = useForegroundExecByToolCall(workspaceId, chatId, id);
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const background = useBackgroundRequest(workspaceId, runtimeUrl, chatId);

  // A call cut off mid-turn is settled to `aborted` at the stream layer, so
  // in-flight styling can key on the call state alone.
  const isInFlight = state === 'started' || state === 'running';
  const live = isInFlight && !!exec?.running;
  const backgroundShellId = shellId ?? exec?.shell_id ?? null;
  const sentToBackground = background.requested || !!backgroundShellId;
  const canSendToBackground = live && !!exec?.can_background && !!runtimeUrl && !sentToBackground;
  const backgroundTask = useBackgroundTaskById(workspaceId, chatId, backgroundShellId, id);
  const interrupted = useInterruptedTaskByToolCall(workspaceId, chatId, 'shell', sentToBackground ? id : null);
  const now = useTickingNow(canSendToBackground || !!backgroundTask?.running);
  // The first live frame marks when this card saw the command start.
  const [liveSinceMs] = useLiveSince(live);
  const showBackgroundControl = canSendToBackground
    && liveSinceMs != null && now - liveSinceMs >= BACKGROUND_CONTROL_DELAY_MS;
  const countdown = canSendToBackground ? backgroundCountdownSeconds(exec?.background_at, now) : null;
  const backgroundStatus = sentToBackground ? executeBackgroundStatus(backgroundTask, now, interrupted) : null;

  const sendToBackground = async () => {
    if (!canSendToBackground || !exec) return;
    await background.request(exec.exec_id);
  };
  return {
    exec, isInFlight, live, sentToBackground, backgroundTask, showBackgroundControl,
    countdown, backgroundStatus, backgrounding: background.sending, backgroundError: background.failed, sendToBackground,
  };
}

/** Send to background: appears once a command has run a few seconds, counting down to the runtime's own handoff. */
export function ExecuteBackgroundControl({
  countdown,
  backgrounding,
  onSend,
}: {
  countdown: number | null;
  backgrounding: boolean;
  onSend: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <SendToBackgroundButton kind="execute" countdown={countdown}
      tooltip={t('execute_background_tooltip')} disabled={backgrounding} onClick={onSend} />
  );
}

/** The command in a call's arguments, or the arguments themselves while they stream in. */
function commandFromArgs(args: string): string {
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed.command === 'string') return parsed.command;
  } catch {
    // Args still streaming (partial JSON) or not JSON — fall through.
  }
  return args;
}

/**
 * Terminal card for a foreground `execute` call — replaces the generic
 * tool-call accordion for this tool.
 *
 * Collapsed it is an ordinary tool row — tense-aware verb + command ("Ran
 * command npm test") with the in-flight shimmer, and the exit code when the
 * command failed. While auto mode reviews the command the verb reads
 * "Reviewing"; once it runs, its latest output line streams at the end of
 * the same row, so a long build shows progress without being opened and
 * without a line appearing and disappearing beneath it. Expanded it shows a
 * themed terminal: separate command and scrollable output sections —
 * streamed live while the command runs (the runtime pushes throttled
 * `execute_output` snapshots keyed by tool_call_id), and from the tool result
 * once it completes (covers history reloads and calls that ran without a
 * live stream). Output uses the app's scroll-edge fade and shares one copy
 * action with the command.
 *
 * Every command can continue in the background. Once it has run for a few
 * seconds the row offers **Send to background**, and shortly before the
 * runtime moves it on its own the row counts down. After a handoff the row
 * follows the shell it became (running, finished, failed or stopped) and opens
 * it in Background tasks.
 */
export function ExecuteLiveTerminal({
  workspaceId,
  chatId,
  id,
  args,
  state,
  output,
  shellId,
  reviewing = false,
  paneId,
}: Props) {
  const { t } = useTranslation('chat');
  useRenderTrace(`ExecTerm:${id}`);
  const {
    exec, isInFlight, live, sentToBackground, backgroundTask, showBackgroundControl,
    countdown, backgroundStatus, backgrounding, backgroundError, sendToBackground,
  } = useExecuteLive({ workspaceId, chatId, id, state, shellId });

  const command = useMemo(() => commandFromArgs(args), [args]);

  // The row is the same model every tool uses ("Ran command <command>",
  // tense-aware verb + shimmer while in flight, exit code on failure).
  const locale = useToolLabelLocale();
  const label = useMemo(
    () => formatToolLabel('execute', args, state, locale),
    [args, state, locale],
  );
  const model = useMemo(
    () => buildToolRowModel({ name: 'execute', args, state, output, label, streamingDiff: null }),
    [args, state, output, label],
  );

  // Live output while running; the authoritative tool result afterwards.
  // The row already carries the exit code, so the result's status line
  // ("Command failed (exit code 1, 41s):") is not repeated inside the terminal.
  const displayOutput = live
    ? exec?.output ?? ''
    : stripCommandResultHeader(output ?? exec?.output ?? '');

  // Keep live and historical calls compact until the user opens the row.
  // Radix mounts the terminal content on demand, while an opened live call
  // continues receiving the same streamed output.
  const [open, setOpen] = useState(false);
  const liveTail = live && !open ? lastOutputLine(exec?.output ?? '') : null;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="animate-tool-call-enter">
        <div className="flex max-w-full items-center gap-2">
          <div className="min-w-0 flex-1">
            <CollapsibleTrigger
              render={
                <ToolRow
                  kind="command"
                  verb={reviewing ? t('tool_reviewing') : model.verb}
                  title={reviewing ? t('auto_reviewer_reviewing') : undefined}
                  target={model.target}
                  command={model.command}
                  meta={<ToolRowMeta model={model} />}
                  trailing={liveTail ? (
                    <span aria-hidden data-live-output-tail className="flex min-w-0 max-w-[24rem] items-center gap-1.5">
                      <span className="shrink-0 text-muted-foreground/40">·</span>
                      <span className="terminal-text min-w-0 truncate font-mono text-xs text-muted-foreground/55">
                        {liveTail}
                      </span>
                    </span>
                  ) : null}
                  inFlight={isInFlight && !sentToBackground}
                  failed={model.failed}
                />
              }
            />
          </div>
          {showBackgroundControl && (
            <SendToBackgroundButton kind="execute" countdown={countdown}
              tooltip={t('execute_background_tooltip')} disabled={backgrounding} onClick={sendToBackground} />
          )}
          {backgroundStatus && (
            <BackgroundStatusChip status={backgroundStatus}
              // Only a shell this call started is opened; a reused ID is not.
              onOpen={paneId && backgroundTask ? () => openTaskInPane(paneId, backgroundTask.shell_id) : undefined} />
          )}
        </div>
        {backgroundError && (
          <p role="alert" className="pt-1 text-xs text-destructive">{t('execute_background_failed')}</p>
        )}
        <CollapsibleContent className="pt-1">
          <CodeSurface>
            <CommandOutput command={command} output={displayOutput} isStreaming={live} scrollFade
              outputClassName="mx-2 mb-2 rounded-md border border-border/60" />
          </CodeSurface>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

const STATUS_TONE: Record<ExecuteBackgroundStatus['kind'], string> = {
  pending: 'text-muted-foreground',
  running: 'text-muted-foreground',
  finished: 'text-muted-foreground',
  failed: 'text-destructive',
  stopped: 'text-muted-foreground',
  interrupted: 'text-muted-foreground',
};

/** The handed-off command's own status, linking to its Background tasks entry. */
function BackgroundStatusChip({ status, onOpen }: { status: ExecuteBackgroundStatus; onOpen?: () => void }) {
  const { t } = useTranslation('chat');
  const label = status.kind === 'running' ? t('execute_background_running', { elapsed: status.elapsed })
    : status.kind === 'finished' ? t('execute_background_finished')
      : status.kind === 'failed' ? t('execute_background_failed_exit', { code: status.code })
        : status.kind === 'stopped' ? t('execute_background_stopped')
          : status.kind === 'interrupted' ? t('tasks_status_interrupted')
            : t('execute_backgrounded');
  const className = cn('shrink-0 text-xs tabular-nums', STATUS_TONE[status.kind]);
  const hint = status.kind === 'interrupted'
    ? t(status.stillRunning ? 'tasks_interrupted_still_running_hint' : 'tasks_interrupted_hint')
    : undefined;
  if (!onOpen) {
    return <span className={className} title={hint} data-execute-background-status={status.kind}>{label}</span>;
  }
  return (
    <Button variant="ghost" size="xs" className={cn('h-auto gap-1 px-1 py-0 font-normal', className)}
      data-execute-background-status={status.kind} onClick={onOpen}
      title={t('execute_background_open')} aria-label={`${label}. ${t('execute_background_open')}`}>
      {label}
      <ArrowUpRightIcon aria-hidden className="size-3" />
    </Button>
  );
}
