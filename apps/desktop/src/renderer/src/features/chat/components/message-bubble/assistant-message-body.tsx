import { memo, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRightIcon, CircleAlertIcon, PlayIcon, RotateCcwIcon } from 'lucide-react';
import type { ContentPart } from 'cairnly-runtime-bindings/structured';
import type { ChatErrorInfo } from 'cairnly-runtime-bindings/stream-manager';
import { buildTimeline, type ActivityStep, type TimelineItem } from 'cairnly-runtime-bindings/timeline';
import { Button } from '@/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { Separator } from '@/ui/separator';
import { useStructuralSharing } from '@/hooks/use-structural-sharing';
import { cn } from '@/lib/utils';
import { useStreamingStatus } from '@/features/chat/hooks/use-stream-state';
import { chatErrorMessage } from '@/features/chat/lib/chat-error';
import { ArtifactCards } from '@/features/artifact/artifact-cards';
import { MarkdownResponse } from './markdown-response';
import { ToolCallPanel } from './tool-call-panel';
import { McpAppCallout } from './mcp-app-callout';
import { InlineHtmlFrame } from './inline-html-frame';
import { InlineHtmlLiveContext } from './inline-html-live';
import { SubagentGroup } from './subagent-group';
import { ExecuteLiveTerminal } from './execute-live-terminal';
import { ReasoningBlock } from './reasoning-block';
import { StreamingStatus } from './streaming-status';
import {
  formatWorkDuration,
  hasToolCall,
  partitionCompletedTimeline,
  timelineItemKey,
  turnOutcome,
  type TurnOutcome,
} from './assistant-message-layout';
import { ToolGroupPanel } from './tool-ui/tool-group';
import { groupActivitySteps } from './tool-ui/tool-groups';
import { useToolCallsUnderReview } from './tool-ui/tool-review';
import { disclosureKey, useRememberedToolPanels, useRememberedWorkOpen } from './disclosure-memory';

type OpenMcpApp = (
  resourceUri: string,
  serverAlias: string,
  toolName: string,
  toolOutput?: string,
  isError?: boolean,
  toolArgs?: string,
) => void;

type RenderAnnotatableText = (content: string, children: ReactNode) => ReactNode;

/**
 * A turn's prose and its stacks of tool rows alternate down this list. They
 * get a little more air between them than the rows inside a stack do, and
 * the same while streaming as after, so nothing moves when a turn ends.
 */
const TIMELINE_LIST_CLASS = 'flex flex-col gap-2';

type AssistantMessageBodyProps = {
  workspaceId: string;
  contentParts: ContentPart[];
  fallbackContent: string;
  isStreaming: boolean;
  isTyping?: boolean;
  streamingStatusLabel?: string;
  isLastMessage?: boolean;
  workDurationMs?: number;
  collapseWorkOnMount?: boolean;
  /** A parent disclosure already owns visibility (Space Assistant details). */
  collapseCompletedWork?: boolean;
  onWorkCollapseComplete?: () => void;
  messageId: string;
  /** Owning chat — needed to look up sub-agent activity for `subagent` tool calls. */
  chatId?: string;
  /** Owning pane — drives "Open in panel" link inside `subagent` tool previews. */
  paneId?: string;
  onOpenMcpApp?: OpenMcpApp;
  renderAnnotatableText?: RenderAnnotatableText;
  /** How the turn ended (the runtime's finish reason); absent while it runs. */
  finishReason?: string | null;
  /** Why the turn failed, when it did. */
  error?: string | null;
  /** Runs the turn again; offered on the newest turn when it failed. */
  onRetry?: () => void;
  /** Carries the turn on in this message; offered on the newest turn when it was stopped, interrupted or cut off. */
  onResume?: () => void;
};

export function AssistantMessageBody({
  workspaceId,
  contentParts,
  fallbackContent,
  isStreaming,
  isTyping,
  streamingStatusLabel,
  isLastMessage,
  workDurationMs,
  collapseWorkOnMount = false,
  collapseCompletedWork = true,
  onWorkCollapseComplete,
  messageId,
  chatId,
  paneId,
  onOpenMcpApp,
  renderAnnotatableText,
  finishReason,
  error,
  onRetry,
  onResume,
}: AssistantMessageBodyProps) {
  const { t } = useTranslation('chat');
  // A turn the user stopped, that failed, or that ran out of room ends on a
  // line that says so — never on whatever it happened to say last.
  const outcome = turnOutcome(finishReason, error);
  const outcomeNotice = !isStreaming && outcome !== 'completed' ? (
    <TurnOutcomeNotice
      workspaceId={workspaceId}
      chatId={chatId ?? null}
      outcome={outcome}
      error={error ?? null}
      isLatest={Boolean(isLastMessage)}
      onRetry={isLastMessage ? onRetry : undefined}
      onResume={isLastMessage ? onResume : undefined}
    />
  ) : null;
  // A turn that has ended folds its work behind "Worked for 2m · 3 edits", as
  // a reloaded one does and as T3 Code's does: the live layout is only for the
  // turn in progress. The chat shell holds the scroll position through the
  // switch until `onWorkCollapseComplete` says the folded layout is in place.
  const liveLayoutRef = useRef(isStreaming);
  const completionRequestedRef = useRef(collapseWorkOnMount);
  const completionReportedRef = useRef(false);
  useLayoutEffect(() => {
    if (isStreaming) liveLayoutRef.current = true;
    if (collapseWorkOnMount) completionRequestedRef.current = true;
  }, [collapseWorkOnMount, isStreaming]);
  useEffect(() => {
    if (isStreaming) {
      completionReportedRef.current = false;
      return;
    }
    if (!liveLayoutRef.current || !completionRequestedRef.current || completionReportedRef.current) return;
    completionReportedRef.current = true;
    onWorkCollapseComplete?.();
  }, [collapseWorkOnMount, isStreaming, onWorkCollapseComplete]);
  // Kept per message across remounts: a row scrolled out of view, or a chat
  // switched away from, comes back with what the reader opened.
  const disclosures = chatId ? disclosureKey(workspaceId, chatId, messageId) : null;
  const [openToolPanels, toggleTool] = useRememberedToolPanels(disclosures);

  const builtTimeline = useMemo(
    () => (contentParts && contentParts.length > 0
      ? buildTimeline(contentParts).filter(
        (item) => item.kind !== 'image' && item.kind !== 'scratch-ref',
      )
      : []),
    [contentParts],
  );
  // Every streamed chunk rebuilds the timeline from scratch. Sharing structure
  // with the last one keeps each item the chunk left alone (the finished tool
  // groups above the line being written) the same object, so its view skips.
  const timeline = useStructuralSharing(builtTimeline);

  // Typing placeholder (pre-first-token)
  if (isTyping) {
    return <StreamingStatus label={streamingStatusLabel ?? t('thinking')} />;
  }

  // Legacy fallback — no structured content available
  if (!contentParts || contentParts.length === 0) {
    // A failed turn that said nothing is saved with its error as the reply;
    // the notice says it once.
    const text = outcome === 'failed' && error && fallbackContent.trim() === error.trim()
      ? ''
      : fallbackContent;
    if (!text) {
      return isStreaming ? <StreamingStatus label={t('generating')} /> : outcomeNotice;
    }
    return (
      <div className="flex flex-col gap-1.5">
        <div className="cairnly-assistant-prose text-sm leading-relaxed">
          {renderAnnotatableText
            ? renderAnnotatableText(
                text,
                <MarkdownResponse isStreaming={isStreaming}>{text}</MarkdownResponse>,
              )
            : <MarkdownResponse isStreaming={isStreaming}>{text}</MarkdownResponse>}
        </div>
        {streamingStatusLabel && <StreamingStatus label={streamingStatusLabel} />}
        {outcomeNotice}
      </div>
    );
  }

  const renderTimelineItem = (
    item: TimelineItem,
    index: number,
    isStreamingThisItem: boolean,
  ) => (
    <TimelineItemView
      key={timelineItemKey(item, index)}
      item={item}
      index={index}
      streaming={isStreamingThisItem}
      messageId={messageId}
      workspaceId={workspaceId}
      chatId={chatId}
      paneId={paneId}
      openToolPanels={openToolPanels}
      onToggleTool={toggleTool}
      onOpenMcpApp={onOpenMcpApp}
      renderAnnotatableText={renderAnnotatableText}
    />
  );

  if (isStreaming || !collapseCompletedWork) {
    return (
      // Both layouts sit in this provider, so the switch between them keeps
      // the root (and !948's single keyed list) in place.
      <InlineHtmlLiveContext.Provider value={isStreaming}>
        <div className={TIMELINE_LIST_CLASS}>
          {timeline.map((item, index) =>
            renderTimelineItem(
              item,
              index,
              isStreaming && !!isLastMessage && index === timeline.length - 1,
            ),
          )}
          <ArtifactCards timeline={timeline} workspaceId={workspaceId} chatId={chatId} paneId={paneId} isStreaming={Boolean(isStreaming)} />
          {streamingStatusLabel && <StreamingStatus label={streamingStatusLabel} />}
        </div>
      </InlineHtmlLiveContext.Provider>
    );
  }

  const { workItems, shownItems, finalItem, resultItems } = partitionCompletedTimeline(timeline, outcome, error ?? null);
  const showWorkDisclosure = hasToolCall(timeline) && workItems.length > 0;
  // One keyed list in the same child slot the streaming branch renders its
  // timeline into: the final text keeps its `text-N` key, so React keeps the
  // mounted reply through completion instead of rebuilding it (re-parsing and
  // re-highlighting all of it), which made the view jump as a stream ended.
  return (
    <InlineHtmlLiveContext.Provider value={false}>
      <div className="flex flex-col gap-3">
        {[
          showWorkDisclosure && (
            <AgentWorkDisclosure
              key="work"
              outcome={outcome}
              durationMs={workDurationMs}
              collapseOnMount={collapseWorkOnMount}
              memoryKey={disclosures}
              // A turn that did not finish opens on where it ended: as it ends,
              // and as the newest turn after a reload. Older ones stay folded.
              defaultOpen={outcome !== 'completed' && (collapseWorkOnMount || Boolean(isLastMessage))}
              onCollapseComplete={onWorkCollapseComplete}
            >
              <div className={TIMELINE_LIST_CLASS}>
                {workItems.map(({ item, index }) => renderTimelineItem(item, index, false))}
              </div>
            </AgentWorkDisclosure>
          ),
          // Shown pages come first of the items that stay, in stream order, so
          // React leaves their frames where they are and moves the text if
          // anything: an iframe moved in the DOM reloads.
          ...shownItems.map(({ item, index }) => renderTimelineItem(item, index, false)),
          finalItem && renderTimelineItem(finalItem.item, finalItem.index, false),
          ...resultItems.map(({ item, index }) => renderTimelineItem(item, index, false)),
          !finalItem && !showWorkDisclosure && (
            <div key="work-inline" className={TIMELINE_LIST_CLASS}>
              {workItems.map(({ item, index }) => renderTimelineItem(item, index, false))}
            </div>
          ),
        ]}
        <ArtifactCards timeline={timeline} workspaceId={workspaceId} chatId={chatId} paneId={paneId} isStreaming={false} />
        {outcomeNotice}
      </div>
    </InlineHtmlLiveContext.Provider>
  );
}


type TimelineItemViewProps = {
  item: TimelineItem;
  index: number;
  /** The stream is writing into this item. */
  streaming: boolean;
  messageId: string;
  workspaceId: string;
  chatId?: string;
  paneId?: string;
  openToolPanels: ReadonlySet<string>;
  onToggleTool: (panelId: string) => void;
  onOpenMcpApp?: OpenMcpApp;
  renderAnnotatableText?: RenderAnnotatableText;
};

/**
 * One timeline item: prose, a run of activity, or a stray result. Memoized
 * over a timeline that shares structure across streamed chunks, so the items
 * a chunk didn't touch skip their render; every tool group above the answer
 * used to redraw on each chunk of it.
 */
const TimelineItemView = memo(function TimelineItemView({
  item,
  index,
  streaming,
  messageId,
  workspaceId,
  chatId,
  paneId,
  openToolPanels,
  onToggleTool,
  onOpenMcpApp,
  renderAnnotatableText,
}: TimelineItemViewProps) {
  const underReview = useToolCallsUnderReview();

  if (item.kind === 'text') {
    return (
      <div className="cairnly-assistant-prose text-sm leading-relaxed">
        {renderAnnotatableText
          ? renderAnnotatableText(
              item.content,
              <MarkdownResponse isStreaming={streaming}>{item.content}</MarkdownResponse>,
            )
          : (
              <MarkdownResponse isStreaming={streaming}>
                {item.content}
              </MarkdownResponse>
            )}
      </div>
    );
  }

  if (item.kind === 'activity-group') {
    const lastStepIndex = item.steps.length - 1;
    const renderStep = (step: ActivityStep, stepIdx: number) => {
      const isLastStep = stepIdx === lastStepIndex;
      const stepStreaming = streaming && isLastStep;
      if (step.kind === 'reasoning') {
        return (
          <ReasoningBlock
            key={`reasoning-${index}-${stepIdx}`}
            content={step.content}
            isStreaming={stepStreaming}
          />
        );
      }
      const tc = step.item;
      const panelId = `tool-${tc.id}`;
      return (
        <div key={panelId}>
          {tc.name === 'execute' && chatId ? (
            <ExecuteLiveTerminal
              workspaceId={workspaceId}
              chatId={chatId}
              id={tc.id}
              args={tc.args ?? ''}
              state={tc.state}
              output={tc.output}
              shellId={tc.shellId}
              reviewing={underReview.has(tc.id)}
              paneId={paneId}
            />
          ) : (
            <ToolCallPanel
              id={panelId}
              name={tc.name}
              args={tc.args ?? ''}
              state={tc.state}
              output={tc.output}
              isError={tc.isError}
              isOpen={openToolPanels.has(panelId)}
              onToggle={onToggleTool}
              isActive={stepStreaming}
              reviewing={underReview.has(tc.id)}
            />
          )}
          {tc.mcpApp && (
            <McpAppCallout
              mcpApp={tc.mcpApp}
              toolName={tc.name}
              toolArgs={tc.args}
              toolOutput={tc.output}
              isError={tc.isError}
              onOpen={onOpenMcpApp}
            />
          )}
        </div>
      );
    };
    // A run owns the same group from its first call; later calls only append.
    return (
      <div className="flex flex-col gap-1.5">
        {groupActivitySteps(item.steps).map((entry) => {
          if (entry.kind === 'step') return renderStep(entry.step, entry.index);
          if (entry.kind === 'delegation') {
            return (
              <SubagentGroup
                key={entry.id}
                id={entry.id}
                workspaceId={workspaceId}
                chatId={chatId}
                paneId={paneId}
                calls={entry.calls}
                openToolPanels={openToolPanels}
                onToggleTool={onToggleTool}
              />
            );
          }
          const last = entry.entries[entry.entries.length - 1]!;
          return (
            <ToolGroupPanel
              key={entry.id}
              workspaceId={workspaceId}
              chatId={chatId ?? null}
              id={entry.id}
              calls={entry.calls}
              streaming={streaming && last.index === lastStepIndex}
              reviewingCallIds={underReview}
              isOpen={openToolPanels.has(entry.id)}
              onToggle={onToggleTool}
            >
              {entry.entries.map(({ step, index: stepIdx }) => renderStep(step, stepIdx))}
            </ToolGroupPanel>
          );
        })}
      </div>
    );
  }

  if (item.kind === 'inline-html') {
    return <InlineHtmlFrame callId={item.callId} title={item.title} html={item.html} reservedHeight={item.height} />;
  }

  if (item.kind === 'elicitation') {
    const p = item.part;
    return (
      <div className="rounded-md border border-border/40 bg-muted/15 px-2 py-1.5 text-xs italic text-muted-foreground/70">
        Elicitation: {p.message} ({p.state})
      </div>
    );
  }

  if (item.kind === 'tool-result-orphan') {
    // Should not normally happen — `StructuredMessageBuilder` and
    // `extractContentParts` both pair results with their calls. We
    // render a plain panel as a debug-friendly fallback.
    const p = item.part;
    const panelId = `orphan-${p.id}`;
    return (
      <div>
        <ToolCallPanel
          id={panelId}
          name={p.name}
          args=""
          state="completed"
          output={p.output}
          isError={p.isError}
          isOpen={openToolPanels.has(panelId)}
          onToggle={onToggleTool}
          isActive={false}
        />
        {p.mcpApp && (
          <McpAppCallout
            mcpApp={p.mcpApp}
            toolName={p.name}
            toolOutput={p.output}
            isError={p.isError}
            onOpen={onOpenMcpApp}
          />
        )}
      </div>
    );
  }

  return null;
});

/** The work header says how the turn ended: "Worked for 2m", "Stopped after 40s". */
const WORK_LABEL_KEYS: Record<TurnOutcome, { plain: string; timed: string }> = {
  completed: { plain: 'worked', timed: 'worked_for' },
  stopped: { plain: 'turn_stopped', timed: 'turn_stopped_after' },
  interrupted: { plain: 'turn_interrupted', timed: 'turn_interrupted_after' },
  failed: { plain: 'turn_failed', timed: 'turn_failed_after' },
  truncated: { plain: 'turn_truncated', timed: 'turn_truncated_after' },
};

function AgentWorkDisclosure({
  outcome,
  durationMs,
  collapseOnMount,
  memoryKey,
  defaultOpen,
  onCollapseComplete,
  children,
}: {
  outcome: TurnOutcome;
  durationMs?: number;
  collapseOnMount: boolean;
  /** Where the reader's open/closed choice is kept for this message. */
  memoryKey: string | null;
  /** Start open, for a turn that did not finish. */
  defaultOpen: boolean;
  onCollapseComplete?: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('chat');
  // Completion is a one-render signal from ChatShell. Latch it so the
  // synchronous reserve-space rerender cannot lose it.
  const collapseOnMountRef = useRef(collapseOnMount);
  const collapseReportedRef = useRef(false);
  // Historical work starts folded. A turn observed live keeps its timeline
  // above, so completion never opens and closes this disclosure for a frame.
  // A turn that did not finish starts open instead, on the step where it ended.
  const [open, setOpen] = useRememberedWorkOpen(memoryKey, defaultOpen);
  const keys = WORK_LABEL_KEYS[outcome];
  const label = durationMs == null
    ? t(keys.plain)
    : t(keys.timed, { duration: formatWorkDuration(durationMs) });

  useEffect(() => {
    // Report once the work is as it will stay: folded for a finished turn,
    // open on where it ended for one that did not finish.
    if (
      !collapseOnMountRef.current
      || (open && !defaultOpen)
      || collapseReportedRef.current
    ) return;
    collapseReportedRef.current = true;
    onCollapseComplete?.();
  }, [defaultOpen, onCollapseComplete, open]);

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="w-full"
    >
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            className="flex h-auto w-full justify-start gap-2 rounded-none px-0 py-1 text-sm font-normal text-muted-foreground/80 hover:bg-transparent hover:text-foreground"
          />
        }
      >
        <span className="shrink-0">{label}</span>
        <ChevronRightIcon size="1em"
          data-icon="inline-end"
          className={cn('transition-transform duration-200', open && 'rotate-90')}
        />
      </CollapsibleTrigger>
      <Separator className="bg-border/70" />
      <CollapsibleContent className="pb-3 pt-3">
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** What the notice says of a turn that ended early without failing. */
const OUTCOME_NOTE_KEYS: Record<Exclude<TurnOutcome, 'completed' | 'failed'>, string> = {
  stopped: 'turn_stopped_by_you',
  interrupted: 'turn_interrupted_note',
  truncated: 'turn_truncated_note',
};

/**
 * The line a turn that did not finish ends on: why it ended, and — on the
 * newest turn — a way to run it again. It reads the same live and after a
 * reload; a live failure's code localizes the error the way the chat's
 * banner does. A stop, an interruption or a cut-off says so in words alone;
 * only a failure carries an icon.
 */
export function TurnOutcomeNotice({
  workspaceId,
  chatId,
  outcome,
  error,
  isLatest,
  onRetry,
  onResume,
}: {
  workspaceId: string;
  chatId: string | null;
  outcome: Exclude<TurnOutcome, 'completed'>;
  error: string | null;
  /** The newest turn: only its error can still be the chat's live one. */
  isLatest: boolean;
  onRetry?: () => void;
  onResume?: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <div role="status" data-turn-outcome={outcome} className="flex min-w-0 items-start gap-2 text-sm">
      {outcome === 'failed' && (
        <CircleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive/80" />
      )}
      {outcome !== 'failed' ? (
        <OutcomeText text={t(OUTCOME_NOTE_KEYS[outcome])} />
      ) : isLatest ? (
        <LiveFailureText workspaceId={workspaceId} chatId={chatId} error={error} />
      ) : (
        <FailureText error={error} errorInfo={null} />
      )}
      {outcome === 'failed' ? (
        onRetry && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={OUTCOME_ACTION_CLASS}
            onClick={onRetry}
            data-turn-retry
          >
            <RotateCcwIcon aria-hidden className="size-3" />
            {t('retry')}
          </Button>
        )
      ) : (
        // A stopped, interrupted or cut-off turn carries on from where it
        // ended; the work it did stays (retrying would discard it and run it
        // all again).
        onResume && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={OUTCOME_ACTION_CLASS}
            onClick={onResume}
            data-turn-resume
          >
            <PlayIcon aria-hidden fill="currentColor" className="size-2.5" />
            {t(outcome === 'truncated' ? 'turn_continue' : 'turn_resume')}
          </Button>
        )
      )}
    </div>
  );
}

function OutcomeText({ text, failed = false }: { text: string; failed?: boolean }) {
  return (
    <span
      className={cn(
        'line-clamp-3 min-w-0 wrap-break-word',
        failed ? 'text-destructive/90' : 'text-muted-foreground',
      )}
      title={text}
    >
      {text}
    </span>
  );
}

/** Why a turn failed, localized from its error code when one is known. */
function FailureText({ error, errorInfo }: { error: string | null; errorInfo: ChatErrorInfo | null }) {
  const { t } = useTranslation('chat');
  const { t: te } = useTranslation('errors');
  return (
    <OutcomeText failed text={error ? chatErrorMessage(error, errorInfo, te) : t('turn_failed_unknown')} />
  );
}

/**
 * The newest failed turn's error, read the way the chat's banner reads it:
 * a live failure carries a code the text can be localized from. Older turns
 * skip this, so status changes while streaming don't re-render them.
 */
function LiveFailureText({
  workspaceId,
  chatId,
  error,
}: {
  workspaceId: string;
  chatId: string | null;
  error: string | null;
}) {
  const live = useStreamingStatus(workspaceId, chatId);
  return <FailureText error={error} errorInfo={live.error === error ? live.errorInfo : null} />;
}

const OUTCOME_ACTION_CLASS =
  '-my-0.5 h-6 shrink-0 gap-1 px-1.5 text-xs font-normal text-muted-foreground hover:text-foreground';

