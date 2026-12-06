import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  GitFork,
  Pencil,
  RotateCcw,
  Save,
  X,
} from 'lucide-react';

import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';
import { DEFAULT_RUNTIME_MODE_ID } from 'cairnly-runtime-bindings/composer-modes';
import { buildTimeline } from 'cairnly-runtime-bindings/timeline';
import {
  findSubAgentTaskForToolCall,
  formatSubAgentTaskPreviewLines,
  type SubAgentTaskMap,
} from 'cairnly-runtime-bindings/sub-agent';
import { cn } from '@/lib/utils';
import { Textarea } from '@/components/ui/textarea';
import { Message, MessageContent } from './Message';
import { Reasoning, ReasoningTrigger, ReasoningContent } from './Reasoning';
import { Tool, ToolHeader, ToolContent, ToolInput, ToolOutput } from './ToolCall';
import { MarkdownResponse } from './MarkdownResponse';
import { PulseDots } from './PulseDots';
import { resolveToolCallOutput, type ToolOutputDisplay } from './toolOutput';
import { getSystemCompactionDetails } from './systemMessage';
import { getPlanMessageModel } from './planMessage';
import type { RuntimePanelTab } from '../../runtimePanel';

type ServiceOption = {
  id: string;
  label: string;
};

type ChatMessageProps = {
  message: StructuredMessage;
  isStreaming: boolean;
  alwaysShowActions?: boolean;
  variants?: StructuredMessage[];
  serviceOptions: ServiceOption[];
  onLoadVariants?: (messageId: string) => void;
  onSelectVariant?: (messageId: string) => void;
  onRetry?: (messageId: string, service?: string | null) => void;
  onEdit?: (messageId: string, content: string, service?: string | null) => void;
  onFork?: (messageId: string) => void;
  onOpenMcpApp?: (resourceUri: string, serverAlias: string) => void;
  onOpenRuntimePanel?: (tab: RuntimePanelTab) => void;
  onRuntimeCommand?: (prompt: string) => void;
  subAgentTasks?: SubAgentTaskMap;
  onRespondToElicitation?: (
    elicitationId: string,
    action: 'accept' | 'decline' | 'cancel',
    content?: Record<string, unknown>,
  ) => void;
};

function previewText(message: StructuredMessage): string {
  const firstText = message.contentParts.find((part) => part.type === 'text');
  const text = firstText?.type === 'text' ? firstText.content : message.content;
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > 56 ? `${normalized.slice(0, 56)}...` : normalized || 'Version';
}

const actionButtonClass = 'inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center border border-border/[0.78] rounded-[5px] bg-transparent text-muted-foreground hover:text-foreground hover:border-ring disabled:opacity-50 disabled:cursor-default transition-colors';

function ActionButton(
  props: React.ButtonHTMLAttributes<HTMLButtonElement> & { label: string; children: React.ReactNode },
) {
  const { className, label, children, ...rest } = props;
  return (
    <button
      type="button"
      className={cn(actionButtonClass, className)}
      aria-label={label}
      title={label}
      {...rest}
    >
      {children}
    </button>
  );
}

function DelegatedTaskPreview({
  lines,
  completed,
  onOpen,
}: {
  lines: string[];
  completed: boolean;
  onOpen?: () => void;
}) {
  if (lines.length === 0) return null;
  const [title, ...details] = lines;
  return (
    <div className="mt-1.5 rounded-md border border-border/[0.58] bg-muted/20 px-2 py-1.5 text-[0.8em]">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="min-w-0 truncate font-medium text-foreground">{title}</div>
        {onOpen && (
          <button
            type="button"
            className="inline-flex min-h-[22px] shrink-0 items-center gap-1 rounded-[5px] border border-border/[0.68] bg-transparent px-1.5 text-muted-foreground hover:border-ring hover:text-foreground"
            aria-label="Open delegated tasks"
            title="Open delegated tasks"
            onClick={onOpen}
          >
            Open
          </button>
        )}
      </div>
      {details.map((line, index) => (
        <div
          key={`${line}-${String(index)}`}
          className={cn('mt-0.5 leading-relaxed', completed ? 'text-muted-foreground' : 'text-foreground')}
        >
          {line}
        </div>
      ))}
    </div>
  );
}

function McpAppCallout({
  mcpApp,
  toolName,
  onOpen,
}: {
  mcpApp: NonNullable<ToolOutputDisplay['mcpApp']>;
  toolName: string;
  onOpen?: (resourceUri: string, serverAlias: string) => void;
}) {
  const serverAlias = mcpApp.serverId || toolName;
  return (
    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[color-mix(in_srgb,var(--vscode-textLink-foreground)_28%,transparent)] bg-[color-mix(in_srgb,var(--vscode-textLink-foreground)_8%,transparent)] px-2 py-1.5 text-[0.8em]">
      <div className="min-w-0">
        <div className="font-medium text-foreground">MCP app available</div>
        <code className="block truncate text-muted-foreground" title={mcpApp.resourceUri}>
          {mcpApp.resourceUri}
        </code>
      </div>
      {onOpen && (
        <button
          type="button"
          className="inline-flex min-h-[24px] shrink-0 items-center gap-1 rounded-[5px] border border-border/[0.78] bg-transparent px-2 text-foreground hover:border-ring"
          onClick={() => onOpen(mcpApp.resourceUri, serverAlias)}
        >
          Open
        </button>
      )}
    </div>
  );
}

function VariantNavigator({
  message,
  variants,
  onLoadVariants,
  onSelectVariant,
}: {
  message: StructuredMessage;
  variants?: StructuredMessage[];
  onLoadVariants?: (messageId: string) => void;
  onSelectVariant?: (messageId: string) => void;
}) {
  const messageId = message.messageId ?? message.id;

  useEffect(() => {
    if ((message.variantCount ?? 1) > 1 && messageId && !variants) {
      onLoadVariants?.(messageId);
    }
  }, [message.variantCount, messageId, onLoadVariants, variants]);
  // Every hook runs before the early return, so the hook count never changes.
  const detailsRef = useRef<HTMLDetailsElement>(null);

  if ((message.variantCount ?? 1) <= 1 || !messageId || !onSelectVariant) {
    return null;
  }

  const items = variants ?? [];
  const currentIndex = items.findIndex((item) => (item.messageId ?? item.id) === messageId);
  const total = items.length > 0 ? items.length : message.variantCount ?? 1;
  const fallbackIndex = Math.max(0, (message.variantPosition ?? 1) - 1);
  const effectiveIndex = currentIndex >= 0 ? currentIndex : fallbackIndex;
  const canNavigate = items.length > 0;
  const visibleItems = items.length > 0 ? items : [message];
  const currentLabel = `${String(effectiveIndex + 1)}/${String(total)}`;

  return (
    <div className="inline-flex items-center gap-[3px]">
      <button
        type="button"
        className={actionButtonClass}
        disabled={!canNavigate || effectiveIndex <= 0}
        aria-label="Previous variant"
        title="Previous variant"
        onClick={() => {
          const target = items[effectiveIndex - 1];
          if (target) {
            onSelectVariant(target.messageId ?? target.id);
          }
        }}
      >
        <ChevronLeft size={14} aria-hidden />
      </button>
      <details
        ref={detailsRef}
        className="relative"
        onToggle={(event) => {
          if ((event.currentTarget as HTMLDetailsElement).open) {
            onLoadVariants?.(messageId);
          }
        }}
      >
        <summary
          className={cn(
            actionButtonClass,
            'w-auto min-w-[34px] gap-[3px] px-1.5 list-none cursor-pointer [&::-webkit-details-marker]:hidden',
          )}
          aria-label={`Variant ${currentLabel}`}
        >
          <span>{currentLabel}</span>
          <ChevronDown size={12} aria-hidden />
        </summary>
        <div
          className="absolute top-[calc(100%+4px)] left-0 z-[4] min-w-[168px] max-w-[240px] grid gap-0.5 p-1 border border-border rounded-lg bg-background"
          role="menu"
          aria-label="Message variants"
        >
          {visibleItems.map((item, index) => {
            const itemId = item.messageId ?? item.id;
            const isActive = itemId === messageId;
            return (
              <button
                key={itemId}
                type="button"
                role="menuitemradio"
                aria-checked={isActive}
                className={cn(
                  'grid gap-px w-full py-[5px] px-[7px] border-0 rounded-md bg-transparent text-muted-foreground text-left',
                  'hover:bg-accent/[0.78] hover:text-foreground',
                  isActive && 'bg-accent/[0.78] text-foreground',
                )}
                onClick={() => {
                  onSelectVariant(itemId);
                  detailsRef.current?.removeAttribute('open');
                }}
              >
                <span className="text-[0.7em]">{index + 1}/{total}</span>
                <span className="overflow-hidden text-ellipsis whitespace-nowrap text-[0.8em]">{previewText(item)}</span>
              </button>
            );
          })}
        </div>
      </details>
      <button
        type="button"
        className={actionButtonClass}
        disabled={!canNavigate || effectiveIndex >= total - 1}
        aria-label="Next variant"
        title="Next variant"
        onClick={() => {
          const target = items[effectiveIndex + 1];
          if (target) {
            onSelectVariant(target.messageId ?? target.id);
          }
        }}
      >
        <ChevronRight size={14} aria-hidden />
      </button>
    </div>
  );
}

function execCommandCopyFallback(text: string): void {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
  } catch {
    // Clipboard unavailable
  }
}

export const ChatMessage = React.memo(function ChatMessage({
  message,
  isStreaming,
  alwaysShowActions = false,
  variants,
  serviceOptions,
  onLoadVariants,
  onSelectVariant,
  onRetry,
  onEdit,
  onFork,
  onOpenMcpApp,
  onOpenRuntimePanel,
  onRuntimeCommand,
  subAgentTasks = {},
  onRespondToElicitation,
}: ChatMessageProps) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [editService, setEditService] = useState(serviceOptions[0]?.id ?? DEFAULT_RUNTIME_MODE_ID);

  useEffect(() => {
    setDraft(message.content);
  }, [message.content, message.id]);

  useEffect(() => {
    if (serviceOptions.length > 0 && !serviceOptions.some((option) => option.id === editService)) {
      setEditService(serviceOptions[0].id);
    }
  }, [editService, serviceOptions]);

  // Before the role branches below, which return early: hooks must run on
  // every render.
  const timeline = useMemo(() => buildTimeline(message.contentParts), [message.contentParts]);

  function copyMessage() {
    const text = message.content || message.contentParts.map((part: { type: string; content?: string }) => (part.content ?? '')).join('\n');

    const onCopied = () => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    };

    // Prefer Clipboard API; fall back to deprecated execCommand for older webview hosts
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(onCopied, () => {
        execCommandCopyFallback(text);
        onCopied();
      });
    } else {
      execCommandCopyFallback(text);
      onCopied();
    }
  }

  if (message.role === 'status') {
    return (
      <Message from="status">
        <div className="text-muted-foreground">{message.content}</div>
      </Message>
    );
  }

  if (message.role === 'system') {
    const compaction = getSystemCompactionDetails(message);
    if (compaction) {
      return (
        <div className="flex items-center gap-2 py-2 text-[0.78em] text-muted-foreground">
          <div className="h-px flex-1 bg-border/60" />
          <details className="group max-w-[min(520px,80%)]">
            <summary className="cursor-pointer list-none truncate rounded px-1.5 py-0.5 uppercase tracking-wider hover:bg-muted/40 [&::-webkit-details-marker]:hidden">
              {compaction.label}
            </summary>
            {compaction.summary && (
              <div className="mt-1 max-h-36 overflow-auto rounded-md border border-border/60 bg-muted/20 p-2 normal-case tracking-normal text-foreground/85">
                {compaction.summary}
              </div>
            )}
          </details>
          <div className="h-px flex-1 bg-border/60" />
        </div>
      );
    }
    return (
      <Message from="status">
        <div className="text-muted-foreground">{message.content}</div>
      </Message>
    );
  }

  if (message.role === 'plan') {
    const plan = getPlanMessageModel(message);
    if (!plan) return null;
    return (
      <div
        className="my-1.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-[0.84em]"
        data-message-role="plan"
        data-plan-slug={plan.slug}
      >
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-[0.78em] uppercase tracking-wider text-muted-foreground">Plan</span>
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{plan.name}</span>
          {plan.isActive && (
            <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[0.72em] text-primary">active</span>
          )}
        </div>
        {plan.preview && (
          <div className="mt-1 truncate text-muted-foreground" title={message.content}>
            {plan.preview}
          </div>
        )}
        {onRuntimeCommand && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {plan.slug && (
              <button
                type="button"
                className="inline-flex min-h-[24px] items-center rounded-[5px] border border-border/[0.78] bg-transparent px-2 text-muted-foreground hover:border-ring hover:text-foreground"
                onClick={() => {
                  if (onOpenRuntimePanel) {
                    onOpenRuntimePanel('plans');
                    return;
                  }
                  onRuntimeCommand(`/plan ${plan.slug}`);
                }}
              >
                View
              </button>
            )}
            {plan.isActive && (
              <button
                type="button"
                className="inline-flex min-h-[24px] items-center rounded-[5px] border border-primary/40 bg-transparent px-2 text-primary hover:bg-primary/10"
                onClick={() => onRuntimeCommand(`/plan accept ${plan.slug}`)}
              >
                Accept
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  if (message.role === 'user') {
    const messageId = message.messageId ?? message.id;
    return (
      <div className="flex w-full items-start justify-between gap-1.5">
        <div className="min-w-0 flex-1">
          <Message from="user">
          {editing ? (
            <div className="grid gap-1.5">
              <Textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                className="w-full min-h-[72px] px-2 py-1.5 border border-border/[0.88] rounded-lg bg-input text-input-foreground resize-y text-[0.85em] leading-[1.45]"
                rows={4}
              />
              <div className="flex flex-wrap items-center gap-[3px] opacity-100 pointer-events-auto">
                {serviceOptions.length > 0 ? (
                  <select
                    className="min-h-[22px] px-1.5 border border-border/[0.78] rounded-[5px] bg-transparent text-muted-foreground text-[0.8em] hover:text-foreground hover:border-ring transition-colors"
                    value={editService}
                    onChange={(event) => setEditService(event.target.value)}
                  >
                    {serviceOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                ) : null}
                <ActionButton label="Cancel edit" onClick={() => setEditing(false)}>
                  <X size={13} aria-hidden />
                </ActionButton>
                <ActionButton
                  label="Save edit"
                  onClick={() => {
                    onEdit?.(messageId, draft, editService);
                    setEditing(false);
                  }}
                  disabled={!draft.trim()}
                >
                  <Save size={13} aria-hidden />
                </ActionButton>
              </div>
            </div>
          ) : (
            <div className="whitespace-pre-wrap">{message.content}</div>
          )}
          </Message>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 pt-1">
          <VariantNavigator
            message={message}
            variants={variants}
            onLoadVariants={onLoadVariants}
            onSelectVariant={onSelectVariant}
          />
          {!editing && (
            <div className={cn(
              'flex flex-wrap items-center gap-[3px] transition-opacity duration-100',
              alwaysShowActions ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none group-hover/msg:opacity-100 group-hover/msg:pointer-events-auto',
            )}>
              <ActionButton label={copied ? 'Copied' : 'Copy message'} onClick={copyMessage}>
                {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
              </ActionButton>
              <ActionButton label="Edit message" onClick={() => setEditing(true)}>
                <Pencil size={13} aria-hidden />
              </ActionButton>
              <ActionButton label="Fork chat here" onClick={() => onFork?.(messageId)}>
                <GitFork size={13} aria-hidden />
              </ActionButton>
            </div>
          )}
        </div>
      </div>
    );
  }

  const parts = message.contentParts;
  const messageId = message.messageId ?? message.id;

  return (
    <>
      <Message from="assistant">
        <MessageContent className="flex flex-col gap-1.5 space-y-0">
          {timeline.length === 0 && message.content.trim() ? (
            <MarkdownResponse isStreaming={isStreaming}>{message.content}</MarkdownResponse>
          ) : null}

          {timeline.map((item, index) => {
            const isLastItem = index === timeline.length - 1;
            const isStreamingThisItem = isStreaming && isLastItem;

            if (item.kind === 'text') {
              return (
                <MarkdownResponse key={`${message.id}-text-${index}`} isStreaming={isStreamingThisItem}>
                  {item.content}
                </MarkdownResponse>
              );
            }

            if (item.kind === 'activity-group') {
              return (
                <div key={`${message.id}-activity-${index}`} className="flex flex-col gap-1.5">
                  {item.steps.map((step, stepIndex) => {
                    const isLastStep = stepIndex === item.steps.length - 1;
                    const stepStreaming = isStreamingThisItem && isLastStep;

                    if (step.kind === 'reasoning') {
                      return (
                        <Reasoning
                          key={`${message.id}-reasoning-${index}-${stepIndex}`}
                          isStreaming={stepStreaming}
                        >
                          <ReasoningTrigger isStreaming={stepStreaming} />
                          <ReasoningContent>{step.content}</ReasoningContent>
                        </Reasoning>
                      );
                    }

                    const part = step.item;
                    const result = resolveToolCallOutput(part, parts);
                    const delegatedTask = part.name === 'task'
                      ? findSubAgentTaskForToolCall(subAgentTasks, part.id)
                      : null;
                    return (
                      <Tool key={part.id} defaultOpen={part.state === 'error'}>
                        <ToolHeader
                          name={part.name}
                          state={part.state}
                          args={part.args}
                          isActive={stepStreaming}
                        />
                        <ToolContent>
                          <ToolInput input={part.args} />
                          {result && <ToolOutput output={result.output} isError={result.isError} />}
                          {result?.mcpApp && (
                            <McpAppCallout
                              mcpApp={result.mcpApp}
                              toolName={part.name}
                              onOpen={onOpenMcpApp}
                            />
                          )}
                          {delegatedTask && (
                            <DelegatedTaskPreview
                              lines={formatSubAgentTaskPreviewLines(delegatedTask)}
                              completed={delegatedTask.status === 'completed'}
                              onOpen={onOpenRuntimePanel ? () => onOpenRuntimePanel('delegated') : undefined}
                            />
                          )}
                        </ToolContent>
                      </Tool>
                    );
                  })}
                </div>
              );
            }

            if (item.kind === 'tool-result-orphan') {
              const part = item.part;
              return (
                <Tool key={part.id} defaultOpen={Boolean(part.isError)}>
                  <ToolHeader name={part.name} state={part.isError ? 'error' : 'completed'} />
                  <ToolContent>
                    <ToolOutput output={part.output} isError={part.isError} />
                    {part.mcpApp && (
                      <McpAppCallout
                        mcpApp={part.mcpApp}
                        toolName={part.name}
                        onOpen={onOpenMcpApp}
                      />
                    )}
                  </ToolContent>
                </Tool>
              );
            }

            if (item.kind === 'elicitation') {
              const part = item.part;
              const pending = part.state === 'pending';
              return (
                <div
                  key={part.id}
                  className="my-1.5 rounded-md border border-border/[0.72] bg-muted/20 px-2.5 py-2 text-[0.86em] text-muted-foreground"
                >
                  <div className="font-medium text-foreground">Runtime request</div>
                  <div className="mt-1 leading-relaxed">{part.message}</div>
                  <div className="mt-1 text-[0.82em]">
                    {part.serverAlias ? `${part.serverAlias} · ` : ''}{part.state}
                  </div>
                  {pending && onRespondToElicitation && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        className="inline-flex min-h-[24px] items-center gap-1 rounded-[5px] border border-border/[0.78] bg-transparent px-2 text-foreground hover:border-ring"
                        onClick={() => onRespondToElicitation(part.id, 'accept')}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        className="inline-flex min-h-[24px] items-center gap-1 rounded-[5px] border border-border/[0.78] bg-transparent px-2 text-muted-foreground hover:border-ring hover:text-foreground"
                        onClick={() => onRespondToElicitation(part.id, 'decline')}
                      >
                        Decline
                      </button>
                      <button
                        type="button"
                        className="inline-flex min-h-[24px] items-center rounded-[5px] border border-border/[0.78] bg-transparent px-2 text-muted-foreground hover:border-ring hover:text-foreground"
                        onClick={() => onRespondToElicitation(part.id, 'cancel')}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              );
            }

            return null;
          })}

          {timeline.length === 0 && !message.content.trim() && isStreaming ? <PulseDots label="Thinking" /> : null}
        </MessageContent>
      </Message>
      <div className="flex flex-wrap items-center gap-1 mt-[3px]">
        <VariantNavigator
          message={message}
          variants={variants}
          onLoadVariants={onLoadVariants}
          onSelectVariant={onSelectVariant}
        />
        {!isStreaming && (
          <div className={cn(
            'flex flex-wrap items-center gap-[3px] transition-opacity duration-100',
            alwaysShowActions ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none group-hover/msg:opacity-100 group-hover/msg:pointer-events-auto',
          )}>
            <ActionButton label={copied ? 'Copied' : 'Copy message'} onClick={copyMessage}>
              {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
            </ActionButton>
            <ActionButton label="Retry response" onClick={() => onRetry?.(messageId)}>
              <RotateCcw size={13} aria-hidden />
            </ActionButton>
            <ActionButton label="Fork chat here" onClick={() => onFork?.(messageId)}>
              <GitFork size={13} aria-hidden />
            </ActionButton>
          </div>
        )}
      </div>
    </>
  );
});
