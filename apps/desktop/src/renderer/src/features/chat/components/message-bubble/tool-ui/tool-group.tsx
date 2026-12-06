import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ToolCallItem } from 'cairnly-runtime-bindings/timeline';
import { formatToolDiffStat, formatToolLabel } from 'cairnly-runtime-bindings/tool-labels';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { useToolLabelLocale } from '@/features/chat/hooks/use-tool-label-locale';
import { ExecuteBackgroundControl, useExecuteLive } from '../execute-live-terminal';
import { lastOutputLine } from './tool-kind';
import { ToolRow, ToolRowMetaText } from './tool-row';
import { ToolRowMeta } from './tool-row-meta';
import { buildToolRowModel } from './tool-row-model';
import { groupFailures, groupKind, groupPhrases } from './tool-groups';

type ToolGroupPanelProps = {
  workspaceId: string;
  chatId: string | null;
  id: string;
  calls: readonly ToolCallItem[];
  /** The stream is still inside this run. */
  streaming: boolean;
  reviewingCallIds?: ReadonlySet<string>;
  isOpen: boolean;
  onToggle: (id: string) => void;
  children: ReactNode;
};

/**
 * The same disclosure from the first call through completion. New calls
 * append to its contents without replacing earlier rows or the user's open
 * state. Its header follows pending work, then summarizes the completed run.
 */
export function ToolGroupPanel({
  workspaceId, chatId, id, calls, streaming, reviewingCallIds, isOpen, onToggle, children,
}: ToolGroupPanelProps) {
  const { t } = useTranslation('chat');
  const locale = useToolLabelLocale();
  // Reviews identify the waiting action. Otherwise follow the latest pending
  // call: parallel calls can finish in a different order from their arrival.
  const pendingCalls = calls.filter((call) => call.state === 'started' || call.state === 'running');
  const pendingCall = pendingCalls.find((call) => reviewingCallIds?.has(call.id))
    ?? pendingCalls[pendingCalls.length - 1];
  const currentCall = pendingCall ?? calls[calls.length - 1];
  const model = useMemo(() => {
    if (!currentCall) return null;
    const args = currentCall.args ?? '';
    return buildToolRowModel({
      name: currentCall.name, args, state: currentCall.state,
      output: currentCall.output, isError: currentCall.isError,
      label: formatToolLabel(currentCall.name, args, currentCall.state, locale),
      streamingDiff: formatToolDiffStat(currentCall.name, args),
    });
  }, [currentCall, locale]);
  const inFlight = Boolean(pendingCall);
  const reviewing = Boolean(pendingCall && reviewingCallIds?.has(pendingCall.id));
  const summarized = !inFlight && calls.length > 1;
  const failed = groupFailures(calls);
  const summary = groupPhrases(calls)
    .map((phrase) => t('tool_group_' + phrase.key, { count: phrase.count }))
    .join(' · ');

  // The header row. A command that is running adds its live output tail and
  // its Send to background control beside the label, as on its own row.
  const header = (extra?: { trailing?: ReactNode; control?: ReactNode }) => (
    <div className="animate-tool-call-enter">
      <div className="flex max-w-full items-center gap-2">
        <div className="min-w-0 flex-1">
          <CollapsibleTrigger
            render={
              <ToolRow
                kind={summarized ? groupKind(calls) : model?.kind ?? 'group'}
                verb={reviewing ? t('tool_reviewing') : summarized ? summary : model?.verb ?? t('thinking')}
                title={reviewing ? t('auto_reviewer_reviewing') : summarized ? summary : undefined}
                target={summarized ? undefined : model?.target}
                command={summarized ? undefined : model?.command}
                server={summarized ? undefined : model?.server}
                meta={calls.length === 1 && model ? <ToolRowMeta model={model} /> : <>
                  {inFlight && <ToolRowMetaText>{t('tool_group_calls', { count: calls.length })}</ToolRowMetaText>}
                  {failed > 0 && <ToolRowMetaText tone="destructive">{t('work_summary_failed', { count: failed })}</ToolRowMetaText>}
                </>}
                trailing={extra?.trailing}
                failed={failed > 0}
                inFlight={inFlight}
                active={streaming && inFlight}
              />
            }
          />
        </div>
        {extra?.control}
      </div>
    </div>
  );

  return (
    <Collapsible open={isOpen} onOpenChange={() => onToggle(id)}>
      <div data-tool-group={inFlight ? 'streaming' : 'settled'}>
        {pendingCall?.name === 'execute' && chatId ? (
          <GroupLiveCommand workspaceId={workspaceId} chatId={chatId} call={pendingCall} header={header} />
        ) : header()}
        <CollapsibleContent>
          <div className="ml-1.75 flex flex-col gap-0.5 border-l border-border/60 pb-1 pl-3">
            {children}
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}

/** The running command's live tail and background control, for the group header. */
function GroupLiveCommand({
  workspaceId,
  chatId,
  call,
  header,
}: {
  workspaceId: string;
  chatId: string;
  call: ToolCallItem;
  header: (extra: { trailing: ReactNode; control: ReactNode }) => ReactNode;
}) {
  const live = useExecuteLive({
    workspaceId, chatId, id: call.id, state: call.state, shellId: call.shellId,
  });
  const tail = live.live ? lastOutputLine(live.exec?.output ?? '') : null;
  return header({
    trailing: tail ? (
      <span aria-hidden data-live-output-tail className="flex min-w-0 max-w-[24rem] items-center gap-1.5">
        <span className="shrink-0 text-muted-foreground/40">·</span>
        <span className="terminal-text min-w-0 truncate font-mono text-xs text-muted-foreground/55">{tail}</span>
      </span>
    ) : null,
    control: live.showBackgroundControl ? (
      <ExecuteBackgroundControl
        countdown={live.countdown}
        backgrounding={live.backgrounding}
        onSend={live.sendToBackground}
      />
    ) : null,
  });
}
