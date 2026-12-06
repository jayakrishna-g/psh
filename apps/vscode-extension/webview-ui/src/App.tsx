import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Brain,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  GitFork,
  ListTodo,
  LoaderCircle,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Send,
  Server,
  Sparkles,
  User,
  X,
} from 'lucide-react';

import type { ComposerPreferences } from 'cairnly-runtime-bindings';
import {
  buildDenyApprovalResponse,
  buildQuestionAnswerResponse,
  formatApprovalArgs,
  formatApprovalCallSummary,
  isQuestionApprovalCall,
  parseApprovalQuestions,
  type ApprovalDecisionWire,
  type QuestionDecisionWire,
} from 'cairnly-runtime-bindings/approval';
import type { PendingApproval, PendingApprovalCall } from 'cairnly-runtime-bindings/stream-manager';
import { subAgentTasksArray } from 'cairnly-runtime-bindings/sub-agent';
import type { HostToWebviewMessage, WebviewToHostMessage } from '../../shared/protocol';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from '@/components/ui/tooltip';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { ChatHistory } from './components/chat/ChatHistory';
import { MessageList } from './components/chat/MessageList';
import {
  getLatestActivePlanMessageModel,
  type PlanMessageModel,
} from './components/chat/planMessage';
import { RichComposer } from './components/composer/RichComposer';
import { ErrorBoundary } from './components/ErrorBoundary';
import {
  shouldShowComposerStatus,
  shouldShowHomeMarketplace,
  shouldStartNewChatFromComposer,
  topbarTitleForView,
} from './appViewModel';
import { buildPromptHistory } from './composer';
import type { RuntimePanelTab } from './runtimePanel';
import { useViewStore, useViewState, restorePersistedState } from './store';
import { getVsCodeApi, postHostMessage } from './webviewHost';

function postMessage(message: WebviewToHostMessage): void {
  postHostMessage(message);
}

const TAB_TITLE_MAX_WIDTH = 100;

const iconBtnClass = 'inline-flex items-center justify-center h-6 w-6 p-0 border border-transparent rounded-[5px] bg-[var(--vscode-sideBar-background)] text-[0.8em] text-muted-foreground transition-colors hover:border-ring hover:bg-accent hover:text-foreground focus:outline-none focus-visible:outline-none';
const menuIconClass = 'mr-2 h-3.5 w-3.5';

function TopbarIconButton({
  label,
  active = false,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className={cn(iconBtnClass, active && 'border-ring bg-accent text-foreground')}
            aria-label={label}
            onClick={onClick}
          >
            {children}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="text-xs">
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function NoticeBanner({
  notice,
  onDismiss,
}: {
  notice: string;
  onDismiss: () => void;
}) {
  const isErrorish = /\b(error|failed|unable|denied)\b/i.test(notice);
  return (
    <div
      className={cn(
        'mb-1.5 flex max-h-40 items-start gap-2 overflow-auto rounded-md border px-3 py-2 text-[0.84em] leading-relaxed',
        isErrorish
          ? 'border-[color-mix(in_srgb,var(--vscode-errorForeground)_45%,transparent)] bg-[color-mix(in_srgb,var(--vscode-errorForeground)_8%,transparent)] text-foreground'
          : 'border-[color-mix(in_srgb,var(--vscode-input-border)_45%,transparent)] bg-[color-mix(in_srgb,var(--vscode-textBlockQuote-background)_22%,transparent)] text-muted-foreground',
      )}
      role="status"
      aria-live="polite"
    >
      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">{notice}</div>
      <button
        type="button"
        className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        aria-label="Dismiss notice"
        onClick={onDismiss}
      >
        <X size={12} />
      </button>
    </div>
  );
}

function RuntimeViewsMenu({
  disabled,
  delegatedTaskCount,
  onOpenPanel,
  onShowDelegatedTasks,
}: {
  disabled: boolean;
  delegatedTaskCount: number;
  onOpenPanel: (tab: RuntimePanelTab) => void;
  onShowDelegatedTasks: () => void;
}) {
  return (
    <DropdownMenu>
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={cn(
                  iconBtnClass,
                  disabled && 'opacity-50 pointer-events-none',
                )}
                aria-disabled={disabled}
                aria-label="Runtime views"
              >
                <PanelRight size={13} />
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom" className="text-xs">
            Runtime views
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <DropdownMenuContent align="end" className="min-w-[190px]">
        <DropdownMenuLabel className="text-[0.78em] tracking-wider uppercase text-muted-foreground font-normal">
          Runtime views
        </DropdownMenuLabel>
        <DropdownMenuItem disabled={disabled} onClick={() => onOpenPanel('todos')}>
          <ListTodo className={menuIconClass} />
          Todos
        </DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} onClick={() => onOpenPanel('plans')}>
          <ClipboardList className={menuIconClass} />
          Plans
        </DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} onClick={() => onOpenPanel('memory')}>
          <Brain className={menuIconClass} />
          Memory
        </DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} onClick={() => onOpenPanel('skills')}>
          <Sparkles className={menuIconClass} />
          Skills
        </DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} onClick={() => onOpenPanel('mcp')}>
          <Server className={menuIconClass} />
          MCP config
        </DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} onClick={() => onOpenPanel('catalog')}>
          <Search className={menuIconClass} />
          Catalog
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={disabled} onClick={onShowDelegatedTasks}>
          <GitFork className={menuIconClass} />
          Delegated tasks{delegatedTaskCount > 0 ? ` (${delegatedTaskCount > 9 ? '9+' : String(delegatedTaskCount)})` : ''}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/* ─── Tab Status ─── */

const tabStatusStyles: Record<string, string> = {
  ready: 'bg-transparent',
  starting: 'bg-[color-mix(in_srgb,var(--vscode-textLink-foreground)_85%,transparent)]',
  error: 'bg-[color-mix(in_srgb,var(--vscode-errorForeground)_85%,transparent)]',
};

type ApprovalResponder = (
  decisions: Record<string, ApprovalDecisionWire>,
  answers?: Record<string, QuestionDecisionWire>,
) => void;

const HORIZONTAL_APPROVAL_OPTION_MAX_CHARS = 20;

function ApprovalBanner({
  pending,
  onRespond,
}: {
  pending: PendingApproval;
  onRespond: ApprovalResponder;
}) {
  const [denied, setDenied] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setDenied({});
  }, [pending.request_id]);

  const nonQuestionCalls = useMemo(
    () => pending.tool_calls.filter((call) => !isQuestionApprovalCall(call)),
    [pending.tool_calls],
  );
  const questionCalls = useMemo(
    () => pending.tool_calls.filter((call) => isQuestionApprovalCall(call)),
    [pending.tool_calls],
  );
  const title = nonQuestionCalls.length === 0
    ? questionCalls.length === 1 ? 'Runtime question' : `${questionCalls.length} runtime questions`
    : pending.tool_calls.length === 1 ? 'Approve tool call' : `Approve ${pending.tool_calls.length} tool calls`;

  function allowTools(persist: boolean): void {
    const decisions: Record<string, ApprovalDecisionWire> = {};
    for (const call of nonQuestionCalls) {
      decisions[call.tool_call_id] = denied[call.tool_call_id]
        ? { approved: false, message: 'User denied.' }
        : persist
          ? { approved: true, persist: true }
          : { approved: true };
    }
    onRespond(decisions);
  }

  function denyAll(): void {
    const payload = buildDenyApprovalResponse(pending.tool_calls);
    onRespond(payload.decisions, payload.answers);
  }

  return (
    <div className="mb-1.5 rounded-md border border-[color-mix(in_srgb,var(--vscode-input-border)_45%,transparent)] bg-[color-mix(in_srgb,var(--vscode-textBlockQuote-background)_22%,transparent)] px-3 py-2 text-[0.86em]">
      <div className="mb-1 font-medium">{title}</div>
      <div className="max-h-52 overflow-auto space-y-2">
        {pending.tool_calls.map((call) => (
          isQuestionApprovalCall(call) ? (
            <QuestionApprovalRow
              key={call.tool_call_id}
              call={call}
              onRespond={onRespond}
            />
          ) : (
            <ApprovalCallRow
              key={call.tool_call_id}
              call={call}
              denied={Boolean(denied[call.tool_call_id])}
              onToggleDeny={(value) => {
                setDenied((prev) => {
                  if (value) return { ...prev, [call.tool_call_id]: true };
                  const next = { ...prev };
                  delete next[call.tool_call_id];
                  return next;
                });
              }}
            />
          )
        ))}
      </div>
      <div className="mt-2 flex flex-wrap justify-end gap-1.5">
        <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={denyAll}>
          Deny
        </Button>
        {nonQuestionCalls.length > 0 && (
          <>
            <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => allowTools(false)}>
              Allow once
            </Button>
            <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => allowTools(true)}>
              Allow for this workspace
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function ApprovalCallRow({
  call,
  denied,
  onToggleDeny,
}: {
  call: PendingApprovalCall;
  denied: boolean;
  onToggleDeny: (value: boolean) => void;
}) {
  const summary = formatApprovalCallSummary(call);
  const fallbackArgs = summary === call.tool_name ? formatApprovalArgs(call.args) : '';

  return (
    <div className={cn('rounded-md border p-2', denied ? 'border-[color-mix(in_srgb,var(--vscode-errorForeground)_55%,transparent)]' : 'border-[color-mix(in_srgb,var(--vscode-input-border)_35%,transparent)]')}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex items-center gap-1.5">
          <Badge variant="muted" className="shrink-0 font-mono">{call.tool_name}</Badge>
          <code className="min-w-0 truncate rounded bg-muted/40 px-1.5 py-0.5 font-mono text-[0.82em]" title={summary}>
            {summary}
          </code>
          {denied && <Badge variant="outline" className="shrink-0">Denied</Badge>}
        </div>
        <Button type="button" variant="outline" size="sm" className="h-6 shrink-0 px-2 text-[0.78em]" onClick={() => onToggleDeny(!denied)}>
          {denied ? 'Undo' : 'Deny'}
        </Button>
      </div>
      {fallbackArgs && (
        <pre className="mt-1.5 max-h-24 overflow-auto rounded bg-muted/40 p-2 text-[0.78em] leading-snug">
          {fallbackArgs}
        </pre>
      )}
      {call.reason && <p className="mt-1 text-muted-foreground">{call.reason}</p>}
    </div>
  );
}

function QuestionApprovalRow({
  call,
  onRespond,
}: {
  call: PendingApprovalCall;
  onRespond: ApprovalResponder;
}) {
  const questions = useMemo(() => parseApprovalQuestions(call.args), [call.args]);
  const [drafts, setDrafts] = useState<string[]>(() => questions.map(() => ''));
  const [answers, setAnswers] = useState<Array<string | null>>(() => questions.map(() => null));
  const [submitted, setSubmitted] = useState(false);
  const [cursor, setCursor] = useState(0);

  useEffect(() => {
    setDrafts(questions.map(() => ''));
    setAnswers(questions.map(() => null));
    setSubmitted(false);
    setCursor(0);
  }, [call.tool_call_id, questions.length]);

  function setAnswer(index: number, value: string | null): void {
    setAnswers((prev) => {
      const next = [...prev];
      next[index] = value;
      return next;
    });
  }

  function setDraft(index: number, value: string): void {
    setDrafts((prev) => {
      const next = [...prev];
      next[index] = value;
      return next;
    });
  }

  function submit(finalAnswers: string[]): void {
    if (submitted) return;
    setSubmitted(true);
    const payload = buildQuestionAnswerResponse(call, finalAnswers);
    onRespond(payload.decisions, payload.answers);
  }

  function cancel(): void {
    if (submitted) return;
    setSubmitted(true);
    const payload = buildDenyApprovalResponse([call]);
    onRespond(payload.decisions, payload.answers);
  }

  function advance(): void {
    setCursor((current) => {
      const total = questions.length;
      for (let offset = 1; offset <= total; offset += 1) {
        const next = (current + offset) % total;
        if (!answers[next]?.trim()) return next;
      }
      return Math.min(current + 1, total - 1);
    });
  }

  function chooseAnswer(index: number, value: string): void {
    if (questions.length === 1) {
      submit([value]);
      return;
    }
    setAnswer(index, value);
    requestAnimationFrame(advance);
  }

  function submitDraft(index: number): void {
    const value = drafts[index]?.trim() ?? '';
    if (!value) return;
    if (questions.length === 1) {
      submit([value]);
      return;
    }
    setAnswer(index, value);
    requestAnimationFrame(advance);
  }

  const finalAnswers = answers.map((answer) => answer?.trim() ?? '');
  const answeredCount = finalAnswers.filter(Boolean).length;
  const allAnswered = questions.length > 0 && answeredCount === questions.length;
  const isMulti = questions.length > 1;
  const currentQuestion = questions[cursor];

  if (questions.length === 0) {
    return (
      <div className="rounded-md border border-[color-mix(in_srgb,var(--vscode-input-border)_35%,transparent)] p-2">
        <div className="text-muted-foreground">The runtime asked a question, but the payload was empty.</div>
        <div className="mt-2 flex justify-end">
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={cancel} disabled={submitted}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  if (!currentQuestion) return null;

  return (
    <div className="rounded-md border border-[color-mix(in_srgb,var(--vscode-input-border)_35%,transparent)] p-2">
      {isMulti && (
        <div className="mb-2 flex items-center justify-between text-[0.76em] text-muted-foreground">
          <span>Question {cursor + 1} of {questions.length}</span>
          <span>{answeredCount} / {questions.length} answered</span>
        </div>
      )}
      <ApprovalQuestionBlock
        question={currentQuestion}
        draft={drafts[cursor] ?? ''}
        answer={answers[cursor]}
        disabled={submitted}
        totalQuestions={questions.length}
        onChooseAnswer={(value) => chooseAnswer(cursor, value)}
        onDraftChange={(value) => setDraft(cursor, value)}
        onSubmitDraft={() => submitDraft(cursor)}
        onClearAnswer={() => setAnswer(cursor, null)}
      />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex gap-1">
          {isMulti && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setCursor((value) => Math.max(0, value - 1))}
                disabled={submitted || cursor === 0}
              >
                <ChevronLeft size={13} />
                Previous
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setCursor((value) => Math.min(questions.length - 1, value + 1))}
                disabled={submitted || cursor === questions.length - 1}
              >
                Next
                <ChevronRight size={13} />
              </Button>
            </>
          )}
        </div>
        <div className="flex gap-1.5">
          <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={cancel} disabled={submitted}>
            Cancel
          </Button>
          {isMulti && (
            <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={() => submit(finalAnswers)} disabled={submitted || !allAnswered}>
              Submit answers
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function ApprovalQuestionBlock({
  question,
  draft,
  answer,
  disabled,
  totalQuestions,
  onChooseAnswer,
  onDraftChange,
  onSubmitDraft,
  onClearAnswer,
}: {
  question: ReturnType<typeof parseApprovalQuestions>[number];
  draft: string;
  answer: string | null;
  disabled: boolean;
  totalQuestions: number;
  onChooseAnswer: (value: string) => void;
  onDraftChange: (value: string) => void;
  onSubmitDraft: () => void;
  onClearAnswer: () => void;
}) {
  const compactOptions = useMemo(
    () =>
      Boolean(question.options?.length) &&
      question.options!.length > 1 &&
      question.options!.every((option) => option.length <= HORIZONTAL_APPROVAL_OPTION_MAX_CHARS),
    [question.options],
  );
  const locked = Boolean(answer?.trim());

  return (
    <div className="space-y-1.5">
      <p className="m-0 whitespace-pre-wrap break-words">{question.question}</p>
      {locked ? (
        <div className="flex items-center justify-between gap-2 rounded bg-muted/40 px-2 py-1 text-xs">
          <span className="min-w-0 break-words">
            <span className="text-muted-foreground">Answer: </span>
            {answer}
          </span>
          <Button type="button" variant="ghost" size="sm" className="h-6 shrink-0 px-2 text-[0.78em]" onClick={onClearAnswer} disabled={disabled}>
            Change
          </Button>
        </div>
      ) : (
        <>
          {question.options && question.options.length > 0 && (
            <div className={cn('flex gap-1.5', compactOptions ? 'flex-wrap' : 'flex-col')}>
              {question.options.map((option) => (
                <Button
                  key={option}
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn(
                    'h-auto min-h-7 max-w-full whitespace-normal px-2 py-1 text-xs',
                    compactOptions ? 'text-center' : 'justify-start text-left',
                  )}
                  onClick={() => onChooseAnswer(option)}
                  disabled={disabled}
                >
                  <span className="break-words">{option}</span>
                  {question.recommended === option && <Badge variant="muted" className="ml-1 shrink-0">Recommended</Badge>}
                </Button>
              ))}
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <Input
              value={draft}
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  onSubmitDraft();
                }
              }}
              placeholder={question.options?.length ? 'Or type your own answer...' : 'Type your answer...'}
              disabled={disabled}
              className="h-7 px-2 py-1 text-xs"
            />
            <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2 text-xs" onClick={onSubmitDraft} disabled={disabled || !draft.trim()}>
              {totalQuestions === 1 ? 'Send' : 'OK'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function PlanReviewBanner({
  plan,
  disabled,
  onOpenPlan,
  onAccept,
  onSubmitFeedback,
}: {
  plan: PlanMessageModel;
  disabled: boolean;
  onOpenPlan: () => void;
  onAccept: () => void;
  onSubmitFeedback: (feedback: string) => void;
}) {
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const canSubmitFeedback = Boolean(plan.slug && feedback.trim() && !disabled);

  useEffect(() => {
    setFeedbackOpen(false);
    setFeedback('');
  }, [plan.slug]);

  function submitFeedback(): void {
    const trimmed = feedback.trim();
    if (!trimmed || !plan.slug || disabled) return;
    onSubmitFeedback(trimmed);
    setFeedback('');
    setFeedbackOpen(false);
  }

  return (
    <div className="mb-1.5 rounded-md border border-[color-mix(in_srgb,var(--vscode-input-border)_45%,transparent)] bg-[color-mix(in_srgb,var(--vscode-textBlockQuote-background)_22%,transparent)] px-3 py-2 text-[0.84em]">
      <div className="flex min-w-0 items-center gap-2">
        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
        <ClipboardList size={14} className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{plan.name}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 shrink-0 px-2 text-xs"
          onClick={onOpenPlan}
          disabled={disabled}
        >
          Open plan
        </Button>
      </div>
      {plan.preview && (
        <div className="mt-1 truncate text-[0.78em] text-muted-foreground" title={plan.preview}>
          {plan.preview}
        </div>
      )}
      <div className="mt-2 flex items-center gap-2">
        {!feedbackOpen && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            onClick={() => setFeedbackOpen(true)}
            disabled={disabled || !plan.slug}
          >
            <Pencil size={12} />
            Revise
          </Button>
        )}
        <div className="flex-1" />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 border-primary/40 px-2 text-xs text-primary hover:bg-primary/10"
          onClick={onAccept}
          disabled={disabled || !plan.slug}
        >
          <CheckCircle2 size={12} />
          Accept & edit
        </Button>
      </div>
      {feedbackOpen && (
        <div className="mt-2 grid gap-1.5">
          <textarea
            className="min-h-[54px] w-full resize-y rounded-[5px] border border-border bg-input px-2 py-1.5 text-xs text-input-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
            placeholder="Describe the changes you want..."
            value={feedback}
            onChange={(event) => setFeedback(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                submitFeedback();
              }
            }}
            disabled={disabled}
            autoFocus
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={() => {
                setFeedbackOpen(false);
                setFeedback('');
              }}
              disabled={disabled}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 border-primary/40 px-2 text-xs text-primary hover:bg-primary/10"
              onClick={submitFeedback}
              disabled={!canSubmitFeedback}
            >
              <Send size={12} />
              Send feedback
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function WorkingStatus({ active }: { active: boolean }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-hidden={!active}
      className="mb-1.5 flex h-8 items-center pl-4 pr-1 font-mono text-xs font-bold text-primary"
    >
      <span className={active ? 'inline-flex items-center gap-2' : 'invisible inline-flex items-center gap-2'}>
        <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
        <span className="inline-flex w-[10ch]">
          <span className="animate-working-typewriter inline-block overflow-hidden whitespace-nowrap">
            Working...
          </span>
        </span>
      </span>
    </div>
  );
}

/* ─── App ─── */

export function App() {
  const view = useViewState();
  // Zustand selectors for webview-local UI only.
  const input = useViewStore((s) => s.input);
  const focusRequestKey = useViewStore((s) => s.focusRequestKey);
  const showHistory = useViewStore((s) => s.showHistory);
  const isNewChatMode = useViewStore((s) => s.isNewChatMode);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [dismissedNoticeKey, setDismissedNoticeKey] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<{ key: string; text: string } | null>(null);

  // Actions
  const applyHostMessage = useViewStore((s) => s.applyHostMessage);
  const setInput = useViewStore((s) => s.setInput);
  const setShowHistory = useViewStore((s) => s.setShowHistory);
  const setIsNewChatMode = useViewStore((s) => s.setIsNewChatMode);
  const incrementFocusKey = useViewStore((s) => s.incrementFocusKey);
  const prefillComposer = useViewStore((s) => s.prefillComposer);

  const openChatIdSet = useMemo(
    () => new Set(view.openChats.map((c) => c.chatId)),
    [view.openChats],
  );
  const activeChat = view.chat && view.activeChatId === view.chat.chat_id ? view.chat : null;
  const lastActionableMessageId = useMemo(() => {
    for (let index = view.messages.length - 1; index >= 0; index -= 1) {
      const message = view.messages[index];
      if (message.role === 'user' || message.role === 'assistant') {
        return message.messageId ?? message.id;
      }
    }
    return null;
  }, [view.messages]);
  const userPromptHistory = useMemo(
    () => buildPromptHistory(view.messages),
    [view.messages],
  );
  const latestNoticeLine = useMemo(
    () => {
      for (let index = view.lines.length - 1; index >= 0; index -= 1) {
        const line = view.lines[index];
        if (line.kind === 'status' || line.kind === 'error') return line;
      }
      return null;
    },
    [view.lines],
  );
  const delegatedTasks = useMemo(
    () => subAgentTasksArray(view.subAgentTasks),
    [view.subAgentTasks],
  );
  const activePlan = useMemo(
    () => getLatestActivePlanMessageModel(view.messages),
    [view.messages],
  );
  const showPlanReview = Boolean(
    activePlan &&
    !view.isBusy &&
    !view.pendingApproval &&
    !isNewChatMode &&
    view.runtimeStatus === 'ready' &&
    view.chat,
  );
  const hostNoticeKey = latestNoticeLine?.id ?? view.notice ?? null;
  const hostNoticeText = view.notice ?? (latestNoticeLine?.kind === 'error' ? latestNoticeLine.text : null);
  const visibleNotice = localNotice
    ? localNotice
    : hostNoticeText && hostNoticeKey && hostNoticeKey !== dismissedNoticeKey
      ? { key: hostNoticeKey, text: hostNoticeText }
      : null;

  useEffect(() => {
    setRenamingTabId(null);
    setRenameDraft('');
  }, [view.activeChatId]);

  useEffect(() => {
    getVsCodeApi();
    restorePersistedState();

    const handleMessage = (event: MessageEvent<HostToWebviewMessage>) => {
      if (event.data.type === 'prefillComposer') {
        prefillComposer(event.data.prompt, event.data.focus !== false);
        return;
      }
      applyHostMessage(event.data);
    };
    window.addEventListener('message', handleMessage);
    postMessage({ type: 'ready' });
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, [applyHostMessage, prefillComposer]);

  const sendPreferences = useCallback((nextPreferences: ComposerPreferences): void => {
    postMessage({
      type: 'setComposerPreferences',
      composerPreferences: nextPreferences,
    });
  }, []);

  const searchWorkspaceFiles = useCallback((query: string): void => {
    postMessage({ type: 'searchWorkspaceFiles', query });
  }, []);

  function handleSubmitPrompt(prompt: string): void {
    if (shouldStartNewChatFromComposer({ showHistory, isNewChatMode })) {
      postMessage({ type: 'newChatWithPrompt', prompt });
      setShowHistory(false);
      setIsNewChatMode(false);
    } else {
      postMessage({ type: 'submitPrompt', prompt });
    }
    setInput('');
  }

  function submitRuntimeViewCommand(prompt: string): void {
    setShowHistory(false);
    setIsNewChatMode(false);
    setInput('');
    setLocalNotice(null);
    postMessage({ type: 'submitPrompt', prompt });
  }

  function openRuntimeView(tab: RuntimePanelTab): void {
    postMessage({ type: 'openRuntimeView', tab });
  }

  function showDelegatedTasks(): void {
    openRuntimeView('delegated');
  }

  function showRecentChats(): void {
    setShowHistory(true);
    setIsNewChatMode(false);
    setInput('');
    setLocalNotice(null);
  }

  function startRenameActiveChat(): void {
    if (!activeChat) return;
    setRenamingTabId(activeChat.chat_id);
    setRenameDraft(activeChat.title || '');
  }

  function submitRename(): void {
    if (!renamingTabId) return;
    const title = renameDraft.trim();
    if (title) {
      postMessage({ type: 'renameChat', chatId: renamingTabId, title });
    }
    setRenamingTabId(null);
    setRenameDraft('');
  }

  function respondToApproval(
    decisions: Record<string, ApprovalDecisionWire>,
    answers: Record<string, QuestionDecisionWire> = {},
  ): void {
    const pending = view.pendingApproval;
    const chatId = view.activeChatId;
    if (!pending || !chatId) return;
    postMessage({
      type: 'respondToApproval',
      chatId,
      requestId: pending.request_id,
      decisions,
      answers,
    });
  }

  const showComposerStatus = shouldShowComposerStatus({ showHistory });
  const showHomeMarketplace = shouldShowHomeMarketplace({ showHistory });
  const topbarTitle = topbarTitleForView({
    showHistory,
    isNewChatMode,
    activeChat,
  });

  return (
    <div className="vscode-default-font flex flex-col h-screen overflow-hidden bg-[var(--vscode-sideBar-background)] px-4 py-2">
      <header className="m-0 pb-1 flex items-center justify-between gap-2 border-b border-border/45">
        <div className="flex min-w-0 items-center gap-2">
          <TopbarIconButton
            label="Back to recent chats"
            active={false}
            onClick={showRecentChats}
          >
            <ChevronLeft size={13} />
          </TopbarIconButton>
          <div className="min-w-0">
            {renamingTabId === activeChat?.chat_id && !showHistory ? (
              <Input
                value={renameDraft}
                onChange={(event) => setRenameDraft(event.target.value)}
                onBlur={submitRename}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submitRename();
                  if (event.key === 'Escape') {
                    setRenamingTabId(null);
                    setRenameDraft('');
                  }
                }}
                className="h-6 w-[min(260px,52vw)] px-2 py-0 text-[0.9em] font-semibold"
                autoFocus
              />
            ) : (
              <div className="flex min-w-0 items-center gap-1.5">
                {!showHistory && view.streamingChatIds.includes(view.activeChatId ?? '') && (
                  <span className="relative flex h-2 w-2 shrink-0">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-75" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-green-500" />
                  </span>
                )}
                {!showHistory && !view.streamingChatIds.includes(view.activeChatId ?? '') && (
                  <span className={cn('w-[7px] h-[7px] rounded-full shrink-0', tabStatusStyles[view.runtimeStatus] || 'bg-transparent')} />
                )}
                <h1 className="m-0 min-w-0 truncate text-[0.92em] font-semibold text-foreground">
                  {topbarTitle}
                </h1>
              </div>
            )}
          </div>
        </div>
        <div className="flex gap-0.5 flex-wrap">
          <TopbarIconButton
            label="New chat"
            active={isNewChatMode}
            onClick={() => {
              setShowHistory(false);
              setIsNewChatMode(true);
              setInput('');
              incrementFocusKey();
            }}
          >
            <Plus size={13} />
          </TopbarIconButton>

          <RuntimeViewsMenu
            disabled={view.runtimeStatus !== 'ready' || !view.chat || isNewChatMode}
            delegatedTaskCount={delegatedTasks.length}
            onOpenPanel={openRuntimeView}
            onShowDelegatedTasks={showDelegatedTasks}
          />

          {activeChat && !isNewChatMode && !showHistory && (
            <DropdownMenu>
              <TooltipProvider delayDuration={300}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className={iconBtnClass}
                        aria-label="Chat actions"
                      >
                        <MoreHorizontal size={13} />
                      </button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="text-xs">
                    Chat actions
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
              <DropdownMenuContent align="end" className="min-w-[170px]">
                <DropdownMenuItem onClick={startRenameActiveChat}>
                  <Pencil size={13} className="mr-2" />
                  Rename
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => postMessage({
                    type: 'pinChat',
                    chatId: activeChat.chat_id,
                    pinned: !activeChat.is_pinned,
                  })}
                >
                  {activeChat.is_pinned ? <PinOff size={13} className="mr-2" /> : <Pin size={13} className="mr-2" />}
                  {activeChat.is_pinned ? 'Unpin' : 'Pin'}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!lastActionableMessageId}
                  onClick={() => {
                    if (lastActionableMessageId) {
                      postMessage({ type: 'forkChatAtMessage', messageId: lastActionableMessageId });
                    }
                  }}
                >
                  <GitFork size={13} className="mr-2" />
                  Fork
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="text-destructive"
                  onClick={() => postMessage({ type: 'archiveChat', chatId: activeChat.chat_id })}
                >
                  <Archive size={13} className="mr-2" />
                  Archive
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {/* User menu */}
          <DropdownMenu>
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className={iconBtnClass}
                      aria-label={view.user ? 'Profile' : 'Account'}
                    >
                      <User size={13} />
                    </button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="text-xs">
                  {view.user ? 'Profile' : 'Account'}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
            <DropdownMenuContent align="end" className="min-w-[180px]">
              {view.user ? (
                <>
                  <DropdownMenuLabel className="text-[0.85em] tracking-wider uppercase text-muted-foreground font-normal">Signed in</DropdownMenuLabel>
                  <div className="px-2 py-1 text-sm leading-relaxed">
                    {view.user.name || view.user.username || view.user.id || 'User'}
                  </div>
                  {view.user.email && (
                    <div className="px-2 pb-1 text-sm text-muted-foreground">{view.user.email}</div>
                  )}
                  {view.user.id && (
                    <div className="px-2 pb-1 text-sm text-muted-foreground">ID: {view.user.id}</div>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => postMessage({ type: 'logout' })}>
                    Sign out
                  </DropdownMenuItem>
                </>
              ) : (
                <>
                  <DropdownMenuLabel className="text-[0.85em] tracking-wider uppercase text-muted-foreground font-normal">Account</DropdownMenuLabel>
                  <div className="px-2 py-1 text-sm text-muted-foreground">Not signed in</div>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => postMessage({ type: 'login' })}>
                    Sign in
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      {/* Auth gate */}
      <ErrorBoundary onPostMessage={postMessage}>
        {view.runtimeStatus === 'ready' && !view.user ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <Card className="max-w-[280px] text-center">
              <CardContent className="flex flex-col items-center gap-3 pt-7 pb-7 px-6">
                <div className="flex items-center justify-center w-10 h-10 rounded-full bg-primary/[0.14]">
                  <User size={20} className="text-primary" />
                </div>
                <h2 className="m-0 text-base font-semibold">Sign in to Cairnly</h2>
                <p className="m-0 text-muted-foreground leading-relaxed">Sign in to start chatting with your workspace.</p>
                <Button onClick={() => postMessage({ type: 'login' })} className="rounded-full px-5">
                  Sign in
                </Button>
              </CardContent>
            </Card>
          </div>
        ) : (
          <>
            <div className="flex-1 min-h-0 pt-1">
              {showHistory && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="min-h-0 flex-1">
                    <ChatHistory
                      recentChats={view.recentChats}
                      pinnedChats={view.pinnedChats}
                      activeChatId={view.activeChatId}
                      streamingChatIds={view.streamingChatIds}
                      openChatIds={openChatIdSet}
                      chatBrowseQuery={view.chatBrowseQuery}
                      chatBrowseLimit={view.chatBrowseLimit}
                      chatBrowseHasMore={view.chatBrowseHasMore}
                      onClose={() => setShowHistory(false)}
                      onPostMessage={postMessage}
                      showHeader={false}
                    />
                  </div>
                </div>
              )}
              {!showHistory && (
                <MessageList
                  view={view}
                  isNewChatMode={isNewChatMode}
                  onSuggestionSelect={(prompt) => {
                    setInput(prompt);
                    incrementFocusKey();
                  }}
                  onRetryMessage={(messageId, service) => {
                    postMessage({ type: 'retryMessage', messageId, service });
                  }}
                  onEditMessage={(messageId, content, service) => {
                    postMessage({ type: 'editMessage', messageId, content, service });
                  }}
                  onForkMessage={(messageId) => {
                    postMessage({ type: 'forkChatAtMessage', messageId });
                  }}
                  onLoadVariants={(messageId) => {
                    postMessage({ type: 'loadVariants', messageId });
                  }}
                  onSelectVariant={(messageId) => {
                    postMessage({ type: 'selectVariant', messageId });
                  }}
                  onOpenMcpApp={(resourceUri, serverAlias) => {
                    postMessage({ type: 'openMcpApp', resourceUri, serverAlias });
                  }}
                  onOpenRuntimePanel={openRuntimeView}
                  onRuntimeCommand={submitRuntimeViewCommand}
                  onRespondToElicitation={(elicitationId, action, content) => {
                    const chatId = view.activeChatId;
                    if (!chatId) return;
                    postMessage({ type: 'respondToElicitation', chatId, elicitationId, action, content });
                  }}
                />
              )}
            </div>

            <div className="shrink-0 pt-1 relative z-[5] overflow-visible">
              {showComposerStatus && <WorkingStatus active={view.isBusy} />}
              {showComposerStatus && visibleNotice && (
                <NoticeBanner
                  notice={visibleNotice.text}
                  onDismiss={() => {
                    if (localNotice) {
                      setLocalNotice(null);
                    } else {
                      setDismissedNoticeKey(visibleNotice.key);
                    }
                  }}
                />
              )}
              {showComposerStatus && view.pendingApproval && (
                <ApprovalBanner pending={view.pendingApproval} onRespond={respondToApproval} />
              )}
              {showComposerStatus && showPlanReview && activePlan && (
                <PlanReviewBanner
                  plan={activePlan}
                  disabled={view.isBusy || !view.chat}
                  onOpenPlan={() => openRuntimeView('plans')}
                  onAccept={() => submitRuntimeViewCommand(`/plan accept ${activePlan.slug}`)}
                  onSubmitFeedback={(feedback) => submitRuntimeViewCommand(`/plan feedback ${activePlan.slug} ${feedback}`)}
                />
              )}
              {showHomeMarketplace && (
                <div className="mb-1.5 flex justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1.5 px-2"
                    disabled={view.runtimeStatus !== 'ready'}
                    onClick={() => openRuntimeView('catalog')}
                  >
                    <Sparkles size={13} />
                    Marketplace
                  </Button>
                </div>
              )}
              <RichComposer
                view={view}
                input={input}
                focusRequestKey={focusRequestKey}
                historyMessages={userPromptHistory}
                onInputChange={setInput}
                onSubmitPrompt={handleSubmitPrompt}
                onStopStreaming={() => {
                  postMessage({ type: 'stopStreaming', chatId: view.activeChatId ?? undefined });
                }}
                onSetComposerPreferences={sendPreferences}
                onSearchWorkspaceFiles={searchWorkspaceFiles}
              />
            </div>
          </>
        )}
      </ErrorBoundary>
    </div>
  );
}
