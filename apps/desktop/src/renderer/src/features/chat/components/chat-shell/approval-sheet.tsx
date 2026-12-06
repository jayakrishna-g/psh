import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  XIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { Badge } from '@/ui/badge';
import { Input } from '@/ui/input';
import { Separator } from '@/ui/separator';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import type { DesktopChatTarget, PendingApproval, PendingApprovalCall } from '@/lib/desktop-stream-manager';
import { formatApprovalRowSummary } from 'cairnly-runtime-bindings/tool-labels';
import { useToolLabelLocale } from '@/features/chat/hooks/use-tool-label-locale';
import { ToolDiffView } from '../message-bubble/tool-ui/tool-details';
import { CodeSurface } from '@/ui/code-surface';
import { ToolKindIcon } from '../message-bubble/tool-ui/tool-icon';
import { toolCallDiff, type ToolCallDiff } from '../message-bubble/tool-ui/line-diff';
import { ToolDiffStat } from '../message-bubble/tool-ui/tool-row';
import { humanizeToolAction, parseArgsObject, parseToolName, toolKindOf, type ToolKind } from '../message-bubble/tool-ui/tool-kind';
import { BindingKeys } from '@/features/settings/components/ShortcutKeys';
import { formatBinding } from '@/features/settings/lib/shortcuts-store';
import { ChatBottomSheet } from './bottom-sheet';
import { approvalActionForKey, approvalAriaKeys, approvalBinding, type ApprovalKeyAction } from './approval-keys';
import { ChatAttentionIndicator } from '@/features/notifications/components/ChatAttentionIndicator';
import { formatQuestionCountdown } from './question-countdown';
import { optionIndexForKey, toggledAnswer } from './question-keys';
import {
  ASK_USER_QUESTION_TOOL_NAME,
  isQuestionOnlyApproval,
} from '@/features/chat/lib/pending-interaction';

type ApprovalSheetProps = {
  workspaceId: string;
  runtimeUrl: string | null;
  chatId: string;
  pending: PendingApproval | null;
  /**
   * A slot among the composer's accessories. A collapsed question docks
   * there as a bar above the input rather than shrinking over it.
   */
  dock?: HTMLElement | null;
};

/**
 * Bottom sheet shown when the runtime emits an ``approval_request``.
 *
 * Sits on top of the chat input composer (absolutely positioned at the
 * bottom of the chat-shell container) rather than taking over the whole
 * screen. The footer offers explicit **Allow once** / **Allow for this
 * workspace** / **Deny** actions; users can opt one call out of an
 * otherwise-approved batch via the per-row Deny button before allowing.
 *
 * On submit we call ``desktopStreamManager.respondToApproval`` which
 * posts the decisions back to the runtime; the runtime resumes the
 * agent with ``DeferredToolResults`` and streaming continues on the
 * same chat room — no prompt re-send needed.
 */
export const ApprovalSheet = memo(function ApprovalSheet({
  workspaceId,
  runtimeUrl,
  chatId,
  pending,
  dock = null,
}: ApprovalSheetProps) {
  const { t } = useTranslation('chat');
  const target = runtimeUrl ? { workspaceId, runtimeUrl, chatId } : null;
  // Collapse belongs to one request: the next question arrives open.
  const [collapsedRequestId, setCollapsedRequestId] = useState<string | null>(null);
  const requestId = pending?.request_id ?? null;
  const collapsed = requestId !== null && collapsedRequestId === requestId;
  const setCollapsed = useCallback(
    (value: boolean) => setCollapsedRequestId(value ? requestId : null),
    [requestId],
  );
  const pendingCalls = pending?.tool_calls ?? [];
  const isQuestionRequest = isQuestionOnlyApproval(pendingCalls);
  const questionCount = isQuestionRequest
    ? pendingCalls.reduce((total, call) => total + parseQuestionsArgs(call.args).length, 0)
    : 0;
  const sheetLabel = isQuestionRequest
    ? questionCount <= 1
      ? t('question_from_agent')
      : t('questions_from_agent', { count: questionCount })
    : t('approve_tool_calls');
  // Questions keep the transcript available while the agent waits, and can
  // be collapsed into a bar docked above the composer. Command approvals
  // remain modal until the user makes a permission decision.
  const questionDock = isQuestionRequest ? dock : null;
  return (
    <ChatBottomSheet
      open={Boolean(pending)}
      ariaLabel={sheetLabel}
      modal={!isQuestionRequest}
      transparentOutside={isQuestionRequest}
      dockAbove={isQuestionRequest}
    >
      {pending && target && (
        <ApprovalSheetBody
          target={target}
          pending={pending}
          collapsed={collapsed}
          onCollapsedChange={setCollapsed}
          dock={null}
        />
      )}
    </ChatBottomSheet>
  );
});

function ApprovalSheetBody({
  target,
  pending,
  collapsed,
  onCollapsedChange,
  dock,
}: {
  target: DesktopChatTarget;
  pending: PendingApproval;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  dock: HTMLElement | null;
}) {
  const { t } = useTranslation('chat');
  // Tracks per-row opt-outs. Only `false` (denied) is meaningful; anything
  // else falls under the "Approve all" sweep.
  const [denied, setDenied] = useState<Record<string, boolean>>({});

  // Defensive: tool_calls is always populated for approval kinds, but guard so a
  // malformed pending interaction can never white-screen the whole app.
  const toolCalls = pending.tool_calls ?? [];

  // ask_user_question rows resolve themselves immediately via their own buttons —
  // they don't participate in the batch Approve/Deny workflow.
  const allAreQuestions = useMemo(() => isQuestionOnlyApproval(toolCalls), [toolCalls]);
  const nonQuestionCalls = useMemo(
    () => toolCalls.filter((c) => c.tool_name !== ASK_USER_QUESTION_TOOL_NAME),
    [toolCalls],
  );

  const setDeny = useCallback((id: string, value: boolean) => {
    setDenied((prev) => {
      if (value) return { ...prev, [id]: true };
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const denyAndSubmit = useCallback(() => {
    const out: Record<string, { approved: boolean; message?: string | null }> = {};
    for (const call of pending.tool_calls ?? []) {
      out[call.tool_call_id] = call.tool_name === ASK_USER_QUESTION_TOOL_NAME
        ? { approved: false, message: 'User cancelled.' }
        : { approved: false, message: 'User denied.' };
    }
    desktopStreamManager.respondToApproval(target, pending.request_id, out);
  }, [target, pending]);

  const allowAndSubmit = useCallback((persist: boolean, pattern?: string) => {
    // Approve every non-question row except those the user has explicitly
    // opted out of via the row Deny button. ask_user_question rows always need
    // a real answer and are intentionally left undecided. `pattern` (a persist
    // scope picked from the "Allow for this project" dropdown) only applies in
    // the single-call case where the dropdown is offered.
    const out: Record<string, { approved: boolean; message?: string | null; persist?: boolean; pattern?: string }> = {};
    for (const call of nonQuestionCalls) {
      if (denied[call.tool_call_id]) {
        out[call.tool_call_id] = { approved: false, message: 'User denied.' };
      } else if (persist && pattern) {
        out[call.tool_call_id] = { approved: true, persist: true, pattern };
      } else {
        out[call.tool_call_id] = persist ? { approved: true, persist: true } : { approved: true };
      }
    }
    desktopStreamManager.respondToApproval(target, pending.request_id, out);
  }, [target, pending, nonQuestionCalls, denied]);

  // Scope choices are only offered when a single tool call is pending — with a
  // batch, one dropdown can't speak for heterogeneous targets, so "Allow for
  // this project" lets the runtime pick each call's default sticky prefix.
  const scopeOptions = useMemo(
    () => (nonQuestionCalls.length === 1 ? nonQuestionCalls[0].persist_options ?? [] : []),
    [nonQuestionCalls],
  );

  // Prefer a scoped wildcard (``git diff*``, ``npm run*``) over exact match so
  // the primary "Allow for this project" click stops re-prompting on args.
  // Never default to bare ``*``.
  const recommendedPersistPattern = useMemo(() => {
    const scoped = scopeOptions.find(
      (option) => option.pattern.endsWith('*') && option.pattern !== '*',
    );
    return scoped?.pattern ?? scopeOptions[0]?.pattern;
  }, [scopeOptions]);

  // An external agent's request is allowed for the chat, not as a project
  // rule, or not remembered at all; the button says which.
  const persistScope = nonQuestionCalls.length > 0 && nonQuestionCalls.every(call => call.persist_scope === 'chat')
    ? 'chat'
    : nonQuestionCalls.some(call => call.persist_scope === 'none' || call.persist_scope === 'chat')
      ? 'none'
      : 'project';
  const persistLabel = persistScope === 'chat' ? t('allow_chat') : t('allow_workspace');
  const persistTitle = persistScope === 'chat' ? t('allow_chat_and_resume') : t('allow_workspace_and_resume');
  // A chat grant shows what it covers in words ("git commands"), not a pattern.
  const shownScope = persistScope === 'chat' ? scopeOptions[0]?.label : recommendedPersistPattern;

  const callCount = toolCalls.length;
  const questionCount = toolCalls.length - nonQuestionCalls.length;

  // Keyboard: Cmd+Enter allows once, Cmd+Shift+Enter allows for the project,
  // Cmd+Backspace denies (Ctrl elsewhere). Keys count from inside the prompt,
  // or with nothing focused while it is the only prompt on screen — a
  // terminal or editor in another pane keeps its own Cmd+Enter, and two
  // panes waiting at once never both answer one key press.
  const panelRef = useRef<HTMLDivElement>(null);
  const hasDecisions = nonQuestionCalls.length > 0;
  const decide = useCallback((action: ApprovalKeyAction) => {
    if (action === 'deny') denyAndSubmit();
    else if (action === 'allow-project') {
      // Nothing can be remembered for this request: the key does nothing.
      if (persistScope !== 'none') allowAndSubmit(true, recommendedPersistPattern);
    } else allowAndSubmit(false);
  }, [allowAndSubmit, denyAndSubmit, recommendedPersistPattern, persistScope]);
  useEffect(() => {
    if (!hasDecisions) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const panel = panelRef.current;
      const action = approvalActionForKey(event);
      if (!panel || !action || event.defaultPrevented) return;
      const inside = event.target instanceof Node && panel.contains(event.target);
      if (!inside && !(event.target === document.body && visiblePanels('[data-approval-panel]') === 1)) return;
      event.preventDefault();
      decide(action);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [decide, hasDecisions]);
  // Like a question, the prompt takes the keyboard when it appears over an
  // idle composer — the card itself, not a button, so a stray Enter or Space
  // decides nothing.
  useEffect(() => {
    const panel = panelRef.current;
    if (hasDecisions && panel) takeKeyboardOverComposer(panel);
  }, [hasDecisions, pending.request_id]);

  // One call reads as the question it asks ("Run this command?"); a batch
  // keeps the count, and each row names its own action.
  const single = nonQuestionCalls.length === 1 && callCount === 1 ? nonQuestionCalls[0]! : null;
  const singleKind = single ? toolKindOf(single.tool_name) : null;
  const headerLabel = (() => {
    if (allAreQuestions)
      return questionCount === 1
        ? t('question_from_agent')
        : t('questions_from_agent', { count: questionCount });
    if (single) return approvalTitle(single.tool_name, t);
    if (callCount === 1) return t('approve_tool_call');
    return t('approve_count_tool_calls', { count: callCount });
  })();
  // Built-in tools are named by the title; anything else shows where it comes from.
  const singleSource = single && (singleKind === 'mcp' || singleKind === 'generic') ? single.tool_name : null;
  const singleDescription = useMemo(() => (single ? callDescription(single) : null), [single]);

  return (
    <div
      ref={panelRef}
      tabIndex={hasDecisions ? -1 : undefined}
      data-approval-panel={hasDecisions ? '' : undefined}
      className={cn('flex flex-col outline-hidden', allAreQuestions ? 'gap-0' : 'gap-3 px-4 py-3.5')}
    >
      {!allAreQuestions && (
        <div className="flex items-start gap-2.5" data-approval-header>
          <span
            aria-hidden
            className="mt-px flex size-6 shrink-0 items-center justify-center rounded-md bg-warning/10 text-warning"
          >
            {single && singleKind
              ? <ToolKindIcon kind={singleKind} className="size-3.5" />
              : <ShieldAlertIcon className="size-3.5" />}
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-medium leading-6 text-foreground">{headerLabel}</h2>
            {singleDescription && <ApprovalDescription description={singleDescription} />}
            {single?.reason && (
              <p className="text-xs leading-5 text-muted-foreground">{single.reason}</p>
            )}
          </div>
          {singleSource && (
            <code className="mt-1 max-w-[40%] shrink-0 truncate text-xs text-muted-foreground" title={singleSource}>
              {singleSource}
            </code>
          )}
        </div>
      )}

      <div
        className={cn(
          'flex flex-col',
          allAreQuestions
            ? 'max-h-[min(70vh,42rem)] overflow-hidden'
            : single
              ? 'min-w-0'
              : 'max-h-[40vh] divide-y divide-border/60 overflow-auto border-y border-border/60',
        )}
      >
        {toolCalls.map((call) =>
          call.tool_name === ASK_USER_QUESTION_TOOL_NAME ? (
            <AskUserQuestionRow
              key={call.tool_call_id}
              target={target}
              requestId={pending.request_id}
              call={call}
              standalone={allAreQuestions}
              {...(allAreQuestions ? { collapsed, onCollapsedChange, dock } : {})}
            />
          ) : (
            <ApprovalRow
              key={call.tool_call_id}
              call={call}
              detailed={nonQuestionCalls.length === 1}
              denied={Boolean(denied[call.tool_call_id])}
              onToggleDeny={(v) => setDeny(call.tool_call_id, v)}
            />
          ),
        )}
      </div>

      {nonQuestionCalls.length > 0 && (
        // Deny, the remembered allow, then the plain one-time allow: the
        // default sits last, as in a system dialog, and the permanent choice
        // shows what it will remember before it is clicked.
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground"
            onClick={denyAndSubmit}
            title={withShortcut(t('deny_and_resume'), 'deny')}
            aria-keyshortcuts={approvalAriaKeys('deny')}
          >
            <XIcon size="1em" data-icon="inline-start" aria-hidden />
            {t('deny')}
            <ApprovalKeys action="deny" />
          </Button>
          {pending.response_transport !== 'elicitation' && persistScope !== 'none' && <div className="flex min-w-0 max-w-full items-stretch">
            <Button
              variant="outline"
              size="sm"
              className={cn(
                'min-w-0 max-w-full',
                scopeOptions.length > 1 && 'rounded-r-none border-r-0',
              )}
              onClick={() => allowAndSubmit(true, recommendedPersistPattern)}
              title={withShortcut(
                shownScope ? `${persistTitle} (${shownScope})` : persistTitle,
                'allow-project',
              )}
              aria-keyshortcuts={approvalAriaKeys('allow-project')}
            >
              <ShieldCheckIcon size="1em" data-icon="inline-start" aria-hidden />
              <span className="truncate">{persistLabel}</span>
              {shownScope && (
                <code
                  data-approval-scope
                  className="min-w-0 truncate rounded bg-muted px-1 py-px text-xs font-normal text-muted-foreground"
                >
                  {compactScope(shownScope)}
                </code>
              )}
              <ApprovalKeys action="allow-project" />
            </Button>
            {scopeOptions.length > 1 ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="outline"
                      size="sm"
                      className="rounded-l-none px-2"
                      title={t('approval_scope')}
                      aria-label={t('approval_scope')}
                    />
                  }
                >
                  <ChevronDownIcon size="1em" className="opacity-70" aria-hidden />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-80 max-w-[calc(100vw-2rem)]">
                  <DropdownMenuLabel className="text-xs text-muted-foreground">
                    {t('approval_scope')}
                  </DropdownMenuLabel>
                  {scopeOptions.map((option) => (
                    <DropdownMenuItem
                      key={option.pattern}
                      onSelect={() => allowAndSubmit(true, option.pattern)}
                      className="items-start gap-2"
                    >
                      <CheckIcon
                        aria-hidden
                        className={cn(
                          'mt-0.5 size-3.5 shrink-0',
                          option.pattern === recommendedPersistPattern ? 'text-foreground' : 'invisible',
                        )}
                      />
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-xs font-medium">
                          <ScopeLabel label={option.label} />
                        </span>
                        <code
                          className="truncate text-xs text-muted-foreground"
                          title={option.pattern}
                        >
                          {compactScope(option.pattern, 44)}
                        </code>
                      </div>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>}
          <Button
            size="sm"
            onClick={() => allowAndSubmit(false)}
            title={withShortcut(t('allow_once_and_resume'), 'allow-once')}
            aria-keyshortcuts={approvalAriaKeys('allow-once')}
          >
            <CheckIcon size="1em" data-icon="inline-start" aria-hidden />
            {t('allow_once')}
            <ApprovalKeys action="allow-once" tone="primary" />
          </Button>
        </div>
      )}
    </div>
  );
}

type ParsedQuestion = {
  question: string;
  options: string[] | null;
  multiple: boolean;
  recommended: string | null;
};

type QuestionAnswer = string | string[] | null;

function hasQuestionAnswer(answer: QuestionAnswer): boolean {
  return Array.isArray(answer) ? answer.length > 0 : Boolean(answer?.trim());
}

function hasQuestionResponse(answer: QuestionAnswer, draft: string): boolean {
  return hasQuestionAnswer(answer) || Boolean(draft.trim());
}

/** Typing in a field (the custom answer, the composer) keeps its digits. */
function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement
    && (target.isContentEditable || target.matches('input, textarea, select'));
}

/** Panels matching `selector` on screen; a docked or hidden one doesn't count. */
function visiblePanels(selector: string): number {
  return [...document.querySelectorAll(selector)]
    .filter((panel) => panel.getClientRects().length > 0).length;
}

/** Question panels on screen; a docked one is hidden and doesn't count. */
function visibleQuestionPanels(): number {
  return visiblePanels('[data-agent-question-panel]');
}

/**
 * A panel covering the composer takes the keyboard when it appears, unless a
 * message is under way in that composer or focus is elsewhere in the app (a
 * terminal, an editor, another pane).
 */
function takeKeyboardOverComposer(section: HTMLElement): void {
  const active = document.activeElement;
  if (active && active !== document.body) {
    const covered = section.closest('[role="dialog"]')?.parentElement;
    if (!covered?.contains(active) || section.contains(active)) return;
    if (covered.querySelector('.cairnly-chat-composer-input')?.textContent?.trim()) return;
  }
  section.focus({ preventScroll: true });
}

/** A tooltip that also names the choice's keys: "Allow once and resume (⌘↩)". */
function withShortcut(title: string, action: ApprovalKeyAction): string {
  return `${title} (${formatBinding(approvalBinding(action))})`;
}

/** An approval choice's keys as keycaps inside its button; screen readers get aria-keyshortcuts. */
function ApprovalKeys({ action, tone = 'muted' }: { action: ApprovalKeyAction; tone?: 'muted' | 'primary' }) {
  return (
    <span aria-hidden className="ml-0.5 hidden sm:inline-flex">
      <BindingKeys
        binding={approvalBinding(action)}
        keyClassName={cn(
          'h-4 min-w-4 px-0.5 text-2xs',
          tone === 'primary' ? 'bg-primary-foreground/15 text-primary-foreground/85' : 'bg-muted/80',
        )}
      />
    </span>
  );
}

function serializeQuestionAnswer(answer: QuestionAnswer, customAnswer = ''): string {
  const values = Array.isArray(answer) ? [...answer] : answer?.trim() ? [answer.trim()] : [];
  const custom = customAnswer.trim();
  if (custom && !values.includes(custom)) values.push(custom);
  return values.join(', ');
}

function AskUserQuestionRow({
  target,
  requestId,
  call,
  standalone,
  collapsed: sheetCollapsed,
  onCollapsedChange,
  dock = null,
}: {
  target: DesktopChatTarget;
  requestId: string;
  call: PendingApprovalCall;
  standalone: boolean;
  /** A question-only sheet collapses as a whole; ApprovalSheet owns that. */
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  /** Where the collapsed bar shows: above the composer, not over it. */
  dock?: HTMLElement | null;
}) {
  const { t } = useTranslation('chat');
  const questions = useMemo(() => parseQuestionsArgs(call.args), [call.args]);
  const [drafts, setDrafts] = useState<string[]>(() => questions.map(() => ''));
  const [answers, setAnswers] = useState<QuestionAnswer[]>(() => questions.map(() => null));
  const [submitted, setSubmitted] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [ownCollapsed, setOwnCollapsed] = useState(false);
  const collapsed = onCollapsedChange ? Boolean(sheetCollapsed) : ownCollapsed;
  const docked = collapsed && dock !== null;
  const headerToggleRef = useRef<HTMLButtonElement>(null);
  const dockedToggleRef = useRef<HTMLButtonElement>(null);
  const focusAfterToggle = useRef(false);
  const toggleCollapsed = useCallback(() => {
    focusAfterToggle.current = true;
    if (onCollapsedChange) onCollapsedChange(!collapsed);
    else setOwnCollapsed((value) => !value);
  }, [collapsed, onCollapsedChange]);
  // The toggle moves between the docked bar and the sheet's header; keep the
  // keyboard on whichever one is showing.
  useEffect(() => {
    if (!focusAfterToggle.current) return;
    focusAfterToggle.current = false;
    (docked ? dockedToggleRef : headerToggleRef).current?.focus();
  }, [collapsed, docked]);
  const [now, setNow] = useState(() => Date.now());
  const deadline = call.question_timeout_at;
  useEffect(() => {
    if (deadline === undefined) return;
    const update = () => setNow(Date.now());
    const interval = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', update);
    };
  }, [deadline]);
  const countdown = formatQuestionCountdown(deadline, now);

  const sendAll = useCallback(
    (finalAnswers: string[]) => {
      if (submitted) return;
      setSubmitted(true);
      desktopStreamManager.respondToApproval(
        target,
        requestId,
        {},
        {
          [call.tool_call_id]: { cancelled: false, answers: finalAnswers },
        },
      );
    },
    [target, requestId, call.tool_call_id, submitted],
  );

  const cancel = useCallback(() => {
    if (submitted) return;
    setSubmitted(true);
    desktopStreamManager.respondToApproval(
      target,
      requestId,
      {},
      {
        [call.tool_call_id]: { cancelled: true, message: 'User cancelled.' },
      },
    );
  }, [target, requestId, call.tool_call_id, submitted]);

  const setAnswerAt = useCallback((idx: number, value: QuestionAnswer) => {
    setAnswers((prev) => {
      const next = [...prev];
      next[idx] = value;
      return next;
    });
  }, []);

  const setDraftAt = useCallback((idx: number, value: string) => {
    setDrafts((prev) => {
      const next = [...prev];
      next[idx] = value;
      return next;
    });
  }, []);

  const onDraftChange = useCallback(
    (qIdx: number, value: string) => {
      setDraftAt(qIdx, value);
      const question = questions[qIdx];
      if (question && !question.multiple) {
        setAnswerAt(qIdx, null);
      }
    },
    [questions, setAnswerAt, setDraftAt],
  );

  const moveNext = useCallback(() => {
    setCursor((currentCursor) => Math.min(currentCursor + 1, questions.length - 1));
  }, [questions.length]);

  // Advance cursor to the next unanswered question, falling back to the
  // last index if every question is answered.
  const advance = useCallback(() => {
    setCursor((c) => {
      const total = questions.length;
      for (let step = 1; step <= total; step++) {
        const idx = (c + step) % total;
        if (!hasQuestionAnswer(answers[idx] ?? null)) return idx;
      }
      return Math.min(c + 1, total - 1);
    });
  }, [answers, questions.length]);

  const onOptionChange = useCallback(
    (qIdx: number, value: string | string[]) => {
      const question = questions[qIdx];
      if (!question) return;
      if (question.multiple) {
        const selected = Array.isArray(value) ? value : [];
        setAnswerAt(qIdx, selected.length > 0 ? selected : null);
        return;
      }
      if (typeof value !== 'string' || !value) return;
      setDraftAt(qIdx, '');
      if (questions.length === 1) {
        sendAll([value]);
        return;
      }
      // Set the answer in place and keep the options visible + highlighted so
      // the user can review it when navigating back.
      setAnswerAt(qIdx, value);
      requestAnimationFrame(moveNext);
    },
    [questions, sendAll, setAnswerAt, setDraftAt, moveNext],
  );

  const onSendDraft = useCallback(
    (qIdx: number) => {
      const trimmed = drafts[qIdx]?.trim() ?? '';
      if (!trimmed) return;
      const question = questions[qIdx];
      if (!question) return;
      if (question.multiple) {
        if (questions.length === 1) {
          sendAll([serializeQuestionAnswer(answers[qIdx] ?? null, trimmed)]);
          return;
        }
        requestAnimationFrame(moveNext);
        return;
      }
      if (questions.length === 1) {
        sendAll([trimmed]);
        return;
      }
      setAnswerAt(qIdx, trimmed);
      requestAnimationFrame(advance);
    },
    [drafts, questions, answers, sendAll, setAnswerAt, advance, moveNext],
  );

  const answeredCount = questions.filter(
    (_question, index) => hasQuestionResponse(answers[index] ?? null, drafts[index] ?? ''),
  ).length;
  const allAnswered = answeredCount === questions.length;
  const submitAll = useCallback(() => {
    if (!allAnswered) return;
    sendAll(
      questions.map((_, index) =>
        serializeQuestionAnswer(answers[index] ?? null, drafts[index] ?? ''),
      ),
    );
  }, [allAnswered, answers, drafts, questions, sendAll]);

  // Number keys pick the current question's options, 1 for the first. Never
  // while typing in a field; with nothing focused, only a lone panel answers.
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (collapsed || submitted) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const index = optionIndexForKey(event);
      const section = sectionRef.current;
      if (index === null || event.defaultPrevented || !section || isTypingTarget(event.target)) return;
      const inside = event.target instanceof Node && section.contains(event.target);
      if (!inside && !(event.target === document.body && visibleQuestionPanels() === 1)) return;
      const question = questions[cursor];
      const option = question?.options?.[index];
      if (!question || option === undefined) return;
      event.preventDefault();
      onOptionChange(cursor, question.multiple ? toggledAnswer(answers[cursor] ?? null, option) : option);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [answers, collapsed, cursor, onOptionChange, questions, submitted]);

  // The panel covers the composer. Unless a message is under way there, it
  // takes the keyboard when it appears, so a number key answers at once.
  useEffect(() => {
    const section = sectionRef.current;
    if (!standalone || !section) return;
    takeKeyboardOverComposer(section);
  }, [standalone]);

  const isMulti = questions.length > 1;
  const current = questions[cursor];
  if (!current) return null;

  const title = questions.length === 1
    ? t('question_from_agent')
    : t('questions_from_agent', { count: questions.length });
  const countdownLabel = countdown === null
    ? null
    : countdown === '0:00'
      ? t('question_wait_elapsed')
      : t('question_auto_continue_in', { time: countdown });

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      className={cn(
        'flex min-h-0 flex-col overflow-hidden outline-hidden',
        !standalone && 'rounded-lg border border-border/60',
      )}
      aria-labelledby={`agent-question-${call.tool_call_id}-title`}
      data-agent-question-panel
    >
      <div className="border-b border-border/60">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
          <button
            ref={headerToggleRef}
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 text-left text-sm hover:text-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            aria-controls={`agent-question-${call.tool_call_id}-body`}
            aria-label={t(collapsed ? 'expand_question' : 'collapse_question')}
          >
            {/* The sidebar's own marker for a chat waiting on an answer (the
                warning dot), so the card and the chat's row read as one state. */}
            <ChatAttentionIndicator category="question.pending" decorative />
            <span id={`agent-question-${call.tool_call_id}-title`} className="shrink-0 font-medium">
              {title}
            </span>
            {collapsed && (
              <span className="min-w-0 truncate text-muted-foreground" aria-hidden="true">{current.question}</span>
            )}
          </button>
          {isMulti && !collapsed && (
            <div className="flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => setCursor((currentCursor) => Math.max(0, currentCursor - 1))}
                disabled={submitted || cursor === 0}
                aria-label={t('previous')}
              >
                <ChevronLeftIcon size="1em" data-icon="inline-start" aria-hidden="true" />
              </Button>
              <span className="min-w-14 text-center uppercase tracking-wide tabular-nums">
                {t('question_position', { current: cursor + 1, total: questions.length })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={moveNext}
                disabled={submitted || cursor === questions.length - 1}
                aria-label={t('next')}
              >
                <ChevronRightIcon size="1em" data-icon="inline-end" aria-hidden="true" />
              </Button>
              <span className="ml-2 whitespace-nowrap tabular-nums" aria-live="polite">
                {t('answered_progress', { answered: answeredCount, total: questions.length })}
              </span>
            </div>
          )}
          {countdownLabel !== null && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground" aria-live="off">
              {countdownLabel}
            </span>
          )}
          {isMulti && collapsed && (
            <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
              {cursor + 1}/{questions.length}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0 text-muted-foreground"
            onClick={cancel}
            disabled={submitted}
          >
            {t('cancel')}
          </Button>
          {/* The collapse control sits at the end of the row, up when the question
              is folded away and down when it is open. The row's own button is the
              keyboard control; this repeats it for the pointer. */}
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="-mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
            onClick={toggleCollapsed}
          >
            <ChevronDownIcon className={cn('size-4 transition-transform', collapsed && 'rotate-180')} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div
        id={`agent-question-${call.tool_call_id}-body`}
        className={cn('flex min-h-0 flex-col gap-3 overflow-y-auto px-4 py-3', collapsed && 'hidden')}
      >
        <div className="flex flex-col gap-3">
          <h2
            id={`agent-question-${call.tool_call_id}`}
            className="whitespace-pre-wrap wrap-break-word text-sm font-medium leading-snug text-foreground"
          >
            {current.question}
          </h2>
        </div>

        <QuestionBlock
          q={current}
          draft={drafts[cursor] ?? ''}
          answer={answers[cursor]}
          disabled={submitted}
          onOptionChange={(value) => onOptionChange(cursor, value)}
          onDraftChange={(value) => onDraftChange(cursor, value)}
          onSendDraft={() => onSendDraft(cursor)}
        />
      </div>

      {/* Cancel is in the header; the footer is only for Submit, where answers
          are sent together or picked several at a time. */}
      {(isMulti || current.multiple) && (
        <>
          {!collapsed && <Separator />}
          <footer className={cn('flex items-center justify-end gap-3 px-4 py-2', collapsed && 'hidden')}>
            <Button
              size="sm"
              onClick={submitAll}
              disabled={submitted || !allAnswered}
            >
              {isMulti ? t('submit_answers') : t('submit_answer')}
            </Button>
          </footer>
        </>
      )}
      {docked && dock && createPortal(
        // The collapsed header, docked directly above the composer's input
        // and in its rail. The sheet stays mounted behind it, so answers in
        // progress survive.
        <button
          ref={dockedToggleRef}
          type="button"
          className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-left text-sm shadow-xs transition-colors hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring animate-in fade-in slide-in-from-bottom-1 duration-150"
          onClick={toggleCollapsed}
          aria-expanded={false}
          aria-controls={`agent-question-${call.tool_call_id}-body`}
          data-docked-question
        >
          <ChevronDownIcon className="size-4 shrink-0 rotate-180 text-muted-foreground" aria-hidden="true" />
          <span className="shrink-0 font-medium">{title}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{current.question}</span>
          {countdownLabel !== null && (
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{countdownLabel}</span>
          )}
        </button>,
        dock,
      )}
    </section>
  );
}

function QuestionBlock({
  q,
  draft,
  answer,
  disabled,
  onOptionChange,
  onDraftChange,
  onSendDraft,
}: {
  q: ParsedQuestion;
  draft: string;
  answer: QuestionAnswer;
  disabled: boolean;
  onOptionChange: (value: string | string[]) => void;
  onDraftChange: (value: string) => void;
  onSendDraft: () => void;
}) {
  const { t } = useTranslation('chat');
  const optionItems = q.options?.map((option, index) => {
    const isRecommended = q.recommended === option;
    const selected = Array.isArray(answer) ? answer.includes(option) : answer === option;
    return (
      <ToggleGroupItem
        key={option}
        value={option}
        disabled={disabled}
        aria-keyshortcuts={index < 9 ? String(index + 1) : undefined}
        className="h-auto min-h-9 w-full justify-start gap-2 whitespace-normal rounded-md border-0 bg-transparent px-2.5 py-1.5 text-left text-sm font-normal text-foreground/85 shadow-none hover:bg-hover data-pressed:state-selected data-pressed:text-foreground"
      >
        <span className="min-w-0 flex-1 wrap-break-word">{option}</span>
        {isRecommended && (
          <Badge variant="secondary" className="shrink-0 font-normal">
            {t('recommended')}
          </Badge>
        )}
        {/* The option's key sits at the row's end, flat: its number, in the accent
            once it is picked. */}
        <span
          aria-hidden="true"
          className={cn(
            'flex size-5 shrink-0 items-center justify-center text-xs font-medium tabular-nums text-muted-foreground',
            selected && 'text-primary',
          )}
        >
          {index + 1}
        </span>
      </ToggleGroupItem>
    );
  });

  return (
    <div className="flex flex-col gap-2">
      {q.options && q.options.length > 0 &&
        (q.multiple ? (
          <ToggleGroup
            type="multiple"
            variant="outline"
            value={Array.isArray(answer) ? answer : []}
            onValueChange={onOptionChange}
            className="grid w-full gap-0.5 border-0 bg-transparent p-0"
            aria-label={q.question}
          >
            {optionItems}
          </ToggleGroup>
        ) : (
          <ToggleGroup
            type="single"
            variant="outline"
            value={typeof answer === 'string' ? answer : ''}
            onValueChange={(value) => {
              if (value) onOptionChange(value);
            }}
            className="grid w-full gap-0.5 border-0 bg-transparent p-0"
            aria-label={q.question}
          >
            {optionItems}
          </ToggleGroup>
        ))}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSendDraft();
        }}
      >
        <Input
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          placeholder={
            q.options && q.options.length > 0 ? t('or_type_answer') : t('type_answer')
          }
          disabled={disabled}
          aria-label={q.options && q.options.length > 0 ? t('or_type_answer') : t('type_answer')}
          className="h-9 border-border/60 shadow-none"
        />
      </form>
    </div>
  );
}

function parseQuestionsArgs(args: PendingApprovalCall['args']): ParsedQuestion[] {
  let raw: unknown = args;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = {};
    }
  }
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.questions) ? obj.questions : [];
  const out: ParsedQuestion[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const q = item as Record<string, unknown>;
    const text = typeof q.question === 'string' ? q.question : '';
    if (!text) continue;
    let options: string[] | null = null;
    if (Array.isArray(q.options)) {
      const filtered = q.options.filter((o): o is string => typeof o === 'string');
      options = filtered.length > 0 ? filtered : null;
    }
    const recommended =
      typeof q.recommended === 'string' && options && options.includes(q.recommended)
        ? q.recommended
        : null;
    const multiple = q.multiple === true && options !== null;
    out.push({ question: text, options, multiple, recommended });
  }
  return out;
}

function ApprovalRow({
  call,
  detailed,
  denied,
  onToggleDeny,
}: {
  call: PendingApprovalCall;
  detailed: boolean;
  denied: boolean;
  onToggleDeny: (value: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  // Approval rows read in the app language, like every other tool label.
  const locale = useToolLabelLocale();
  const summary = useMemo(
    () => formatApprovalRowSummary(call.tool_name, call.args, locale),
    [call.tool_name, call.args, locale],
  );
  const description = useMemo(() => callDescription(call), [call]);
  // Batch rows keep one line each; a row opens to the same preview a single
  // call shows, so nothing is approved unread.
  const [expanded, setExpanded] = useState(false);

  if (detailed) {
    // Single pending call: show the whole command, diff or arguments up
    // front — approving something you can't read is the worst outcome. The
    // footer Deny covers this call, so there is no per-row Deny.
    return <ApprovalPayload call={call} />;
  }

  const kind = toolKindOf(call.tool_name);
  const line = summary?.text ?? call.tool_name;
  return (
    <div data-approval-row className="py-2">
      <div className="flex min-w-0 items-center gap-2.5">
        <ToolKindIcon kind={kind} className={cn('size-3.5', denied ? 'text-muted-foreground/50' : 'text-muted-foreground')} />
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className={cn(
            'min-w-0 flex-1 truncate rounded-sm text-left font-mono text-xs outline-hidden transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring',
            denied ? 'text-muted-foreground line-through' : 'text-foreground/90',
          )}
          title={expanded ? undefined : line}
        >
          {line}
        </button>
        {denied && (
          <span className="shrink-0 text-xs text-destructive">{t('denied_status')}</span>
        )}
        <Button
          size="xs"
          variant="ghost"
          className={cn('shrink-0', !denied && 'text-muted-foreground')}
          onClick={() => onToggleDeny(!denied)}
          title={denied ? t('restore_as_approved') : t('deny_this_call')}
        >
          {denied ? t('undo') : t('deny')}
        </Button>
      </div>
      {description && <ApprovalDescription description={description} className="mt-0.5 pl-6" />}
      {call.reason && (
        <p className="mt-0.5 pl-6 text-xs text-muted-foreground">{call.reason}</p>
      )}
      {expanded && (
        <div className="mt-2 pl-6">
          <ApprovalPayload call={call} />
        </div>
      )}
    </div>
  );
}

/** "Run this command?", "Make this edit?" — the question one call asks. */
function approvalTitle(toolName: string, t: (key: string, options?: Record<string, unknown>) => string): string {
  const { action } = parseToolName(toolName);
  switch (toolKindOf(toolName)) {
    case 'command':
      return action.toLowerCase() === 'run_in_background'
        ? t('approval_title_background')
        : t('approval_title_command');
    case 'edit':
      return t('approval_title_edit');
    case 'write':
      return t('approval_title_write');
    case 'read':
      return t('approval_title_read');
    case 'web-fetch':
      return t('approval_title_fetch');
    default:
      return t('approval_title_tool', { tool: humanizeToolAction(action) });
  }
}

function argsText(args: PendingApprovalCall['args']): string | undefined {
  if (args == null) return undefined;
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args);
  } catch {
    return undefined;
  }
}

function stringArg(parsed: Record<string, unknown> | null, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = parsed?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

/** What the agent says a call is for ("Run regression tests"), when it said. */
function callDescription(call: PendingApprovalCall): string | null {
  return stringArg(parseArgsObject(argsText(call.args)), ['description'])?.trim() ?? null;
}

/**
 * The agent's own description of a call. It labels the request; the command,
 * diff or arguments below stay the source of truth for what gets approved.
 */
function ApprovalDescription({ description, className }: { description: string; className?: string }) {
  return (
    <p data-approval-description className={cn('wrap-break-word text-xs leading-5 text-foreground/80', className)}>
      {description}
    </p>
  );
}

/**
 * What a call will do, in full: the command it runs, the diff it makes, the
 * page it opens, or its raw arguments. Shared by a single call and an opened
 * batch row.
 */
function ApprovalPayload({ call }: { call: PendingApprovalCall }) {
  const text = useMemo(() => argsText(call.args), [call.args]);
  const parsed = useMemo(() => parseArgsObject(text), [text]);
  const kind: ToolKind = toolKindOf(call.tool_name);
  const diff = useMemo(
    () => (kind === 'edit' || kind === 'write' ? toolCallDiff(call.tool_name, text) : null),
    [call.tool_name, kind, text],
  );

  if (kind === 'command') {
    const command = stringArg(parsed, ['command', 'cmd', 'script']);
    if (command) return <CommandBlock command={command} prompt />;
  }
  if (diff && diff.lines.length > 0) return <EditPreview diff={diff} />;
  if (kind === 'write' || kind === 'edit' || kind === 'read') {
    const path = stringArg(parsed, ['path', 'file_path', 'file', 'filename']);
    if (path) return <CommandBlock command={path} />;
  }
  if (kind === 'web-fetch') {
    const url = stringArg(parsed, ['url', 'href', 'endpoint']);
    if (url) return <CommandBlock command={url} />;
  }
  return <CommandBlock command={formatArgs(call.args)} />;
}

/**
 * A command (or path, URL, arguments) exactly as it will run: every
 * character, wrapped at spaces rather than mid-word, with a copy button. The
 * `$` marks a shell command and is not part of what gets copied.
 */
function CommandBlock({ command, prompt = false }: { command: string; prompt?: boolean }) {
  return (
    <CodeSurface className="group/command relative">
      <pre
        data-approval-command
        className="max-h-48 overflow-auto whitespace-pre-wrap wrap-break-word py-2.5 pl-3 pr-10 font-mono text-xs leading-5 text-foreground"
      >
        {prompt && <span aria-hidden className="select-none text-muted-foreground">$ </span>}
        {command}
      </pre>
      <CopyTextButton
        text={command}
        className="absolute right-1.5 top-1.5 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/command:opacity-100"
      />
    </CodeSurface>
  );
}

/** An edit or write: the file it touches, how much changes, then the diff. */
function EditPreview({ diff }: { diff: ToolCallDiff }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {diff.path && (
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <code className="min-w-0 truncate text-foreground" title={diff.path}>{diff.path}</code>
          <ToolDiffStat added={diff.added} removed={diff.removed} />
        </div>
      )}
      <ToolDiffView diff={diff} />
    </div>
  );
}

function CopyTextButton({ text, className }: { text: string; className?: string }) {
  const { t } = useTranslation('chat');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const label = copied ? t('copied') : t('copy');
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className={className}
      aria-label={label}
      title={label}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {});
      }}
    >
      {copied ? <CheckIcon size="1em" aria-hidden /> : <CopyIcon size="1em" aria-hidden />}
    </Button>
  );
}

/**
 * A remembered scope short enough to show whole. A command is told apart by
 * its start (`npx tsc …`), a path by its end (`…/chat/lib/*`).
 */
function compactScope(pattern: string, max = 28): string {
  if (pattern.length <= max) return pattern;
  return /\s/.test(pattern) ? `${pattern.slice(0, max - 1)}…` : `…${pattern.slice(-(max - 1))}`;
}

/** Scope labels arrive as "Any `git` command": the backticked part is code. */
function ScopeLabel({ label }: { label: string }) {
  const parts = label.split('`');
  return (
    <>
      {parts.map((part, index) => (index % 2 === 1
        ? <code key={index} className="rounded bg-muted px-1 py-px font-normal">{part}</code>
        : <React.Fragment key={index}>{part}</React.Fragment>))}
    </>
  );
}

function formatArgs(args: PendingApprovalCall['args']): string {
  if (args == null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}
