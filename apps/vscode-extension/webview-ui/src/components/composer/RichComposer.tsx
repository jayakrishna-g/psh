import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, AtSign, Bot, ChevronRight, Cpu, FileText, Info, SlidersHorizontal, Square, Zap } from 'lucide-react';

import type { ComposerPreferences } from 'cairnly-runtime-bindings';
import type { WorkspaceFileSuggestion } from 'cairnly-runtime-bindings/protocol';
import {
  isLlmIdInRegistry,
  resolveDefaultLlmId,
  resolveValidLlmId,
} from 'cairnly-runtime-bindings/llm-selection';
import { sanitizeRuntimeDisplayText } from 'cairnly-runtime-bindings/transcript';
import { isMcpServerEnabledByPreferences } from 'cairnly-runtime-bindings/tools';
import type { SidebarViewState } from '../../../../shared/protocol';
import {
  buildComposerUiModel,
  buildContextIndicatorModel,
  buildSlashCommandUiSuggestions,
  DEFAULT_MODE_ID,
  DESKTOP_MODE_LABELS,
  findTrailingSlashCommandTrigger,
  type ContextIndicatorModel,
} from '../../composer';
import {
  getOverrideBlockReason,
  resetComposerPreferencesForService,
  toggleExtraToolServer,
  toggleMcpToolServer,
} from '../../preferences';
import { buildNextComposerPreferences } from '../../store';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectTrigger, SelectContent, SelectItem } from '@/components/ui/select';
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from '@/components/ui/tooltip';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';

type RichComposerProps = {
  view: SidebarViewState;
  input: string;
  focusRequestKey?: number;
  historyMessages?: string[];
  onInputChange: (value: string) => void;
  onSubmitPrompt: (prompt: string) => void;
  onStopStreaming: () => void;
  onSetComposerPreferences: (preferences: ComposerPreferences) => void;
  onSearchWorkspaceFiles: (query: string) => void;
};

function InfoIcon({ tooltip }: { tooltip: string }) {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex items-center text-muted-foreground opacity-60 cursor-help transition-opacity hover:opacity-100">
            <Info size={12} />
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[240px] text-xs">
          {tooltip}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function ContextRing({ pct }: { pct: number | null }) {
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  const filled = pct == null ? 0 : pct * circumference;
  const empty = circumference - filled;
  return (
    <svg width={12} height={12} viewBox="0 0 12 12" aria-hidden="true" className="shrink-0">
      <circle
        cx={6}
        cy={6}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.22}
        strokeWidth={1.5}
      />
      <circle
        cx={6}
        cy={6}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeDasharray={`${filled} ${empty}`}
        transform="rotate(-90 6 6)"
      />
    </svg>
  );
}

function ContextIndicatorPill({ model }: { model: ContextIndicatorModel }) {
  const toneClass =
    model.tone === 'danger'
      ? 'text-destructive'
      : model.tone === 'warning'
        ? 'text-amber-500'
        : 'text-muted-foreground/70';

  return (
    <HoverCard openDelay={150} closeDelay={80}>
      <HoverCardTrigger asChild>
        <div
          aria-label={model.ariaLabel}
          className={cn(
            'inline-flex h-6 max-w-[132px] shrink-0 cursor-default items-center gap-1.5 rounded-sm px-1',
            'font-mono text-[10px] tabular-nums outline-none focus-visible:ring-1 focus-visible:ring-ring',
            toneClass,
          )}
          tabIndex={0}
        >
          <ContextRing pct={model.percent} />
          <span className="min-w-0 truncate">{model.shortLabel}</span>
        </div>
      </HoverCardTrigger>
      <HoverCardContent side="top" align="end" className="w-56 space-y-2 p-3 text-xs">
        <div className="font-medium text-popover-foreground">Token Consumption</div>
        <div className="font-mono tabular-nums text-popover-foreground">
          {model.exactLabel}
        </div>
        <div className="font-mono tabular-nums text-muted-foreground">
          {model.contextLabel}
        </div>
        {model.percentLabel ? (
          <div className="text-muted-foreground">{model.percentLabel}</div>
        ) : null}
        <div className="text-muted-foreground">
          {model.willCompact ? 'Compaction threshold reached.' : 'Will compact once context fills.'}
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

/* ─── Tool checkbox ─── */

type ToolCheckProps = {
  label: string;
  subtitle?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
};

function ToolCheck({ label, subtitle, checked, disabled, onChange }: ToolCheckProps) {
  return (
    <label
      className={cn(
        'flex items-start gap-2.5 rounded-lg px-2.5 py-1.5',
        'text-[11px] transition-colors hover:bg-muted/50',
        disabled && 'opacity-50 pointer-events-none',
      )}
    >
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onChange(v === true)}
        className="mt-0.5"
      />
      <span className="grid gap-0.5 min-w-0">
        <span className="font-semibold text-foreground truncate">{label}</span>
        {subtitle && <span className="text-[10px] text-muted-foreground truncate">{subtitle}</span>}
      </span>
    </label>
  );
}

/* ─── Chip row ─── */

type ContextChipsProps = {
  composerUi: ReturnType<typeof buildComposerUiModel>;
  disabled: boolean;
  overridesLocked: boolean;
  onRemoveExtraTool: (serverId: string) => void;
};

function ContextChips({ composerUi, disabled, overridesLocked, onRemoveExtraTool }: ContextChipsProps) {
  if (!composerUi.showContextChips) return null;

  return (
    <div className="flex flex-wrap gap-1 px-0.5">
      {composerUi.builtInToolServers.length > 0 && (
        <Badge variant="muted" className="h-5 px-2 rounded-full text-[10px]">
          {composerUi.builtInToolServers.length} built-in tool{composerUi.builtInToolServers.length === 1 ? '' : 's'}
        </Badge>
      )}
      {composerUi.selectedExtraToolChips.map((chip) => (
        <button
          key={chip.id}
          type="button"
          disabled={disabled}
          onClick={() => onRemoveExtraTool(chip.id)}
          className={cn(
            'inline-flex items-center gap-1 h-5 px-2 rounded-full',
            'bg-muted/60 text-muted-foreground text-[10px]',
            'transition-colors hover:bg-muted hover:text-foreground',
            'disabled:opacity-50 disabled:pointer-events-none',
          )}
        >
          {chip.label}
          <span className="text-[9px] leading-none">&times;</span>
        </button>
      ))}
      {overridesLocked && (
        <Badge variant="muted" className="h-5 px-2 rounded-full text-[10px]">
          Mode defaults only
        </Badge>
      )}
      {composerUi.workspaceLocalTools.length > 0 && (
        <Badge variant="muted" className="h-5 px-2 rounded-full text-[10px]">
          {composerUi.workspaceLocalTools.length} workspace tool{composerUi.workspaceLocalTools.length === 1 ? '' : 's'}
        </Badge>
      )}
    </div>
  );
}

/* ─── Main composer ─── */

function resizeTextarea(node: HTMLTextAreaElement | null): void {
  if (!node) return;
  node.style.height = '0px';
  node.style.height = `${String(Math.min(node.scrollHeight, 220))}px`;
}

const controlButtonClass = 'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-accent/35 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring';

function findTrailingFileMention(input: string): { start: number; query: string } | null {
  const match = /(^|\s)@([^\s@]*)$/.exec(input);
  if (!match || match.index < 0) return null;
  return {
    start: match.index + (match[1]?.length ?? 0),
    query: match[2] ?? '',
  };
}

type FloatingSuggestion =
  | {
      kind: 'slash-command';
      key: string;
      label: string;
      description?: string;
      value: string;
      mode: 'edit' | 'plan' | 'dangerous-edit';
    }
  | {
      kind: 'slash-skill';
      key: string;
      label: string;
      description?: string;
      value: string;
    }
  | {
      kind: 'file';
      key: string;
      label: string;
      description?: string;
      path: string;
    };

function suggestionSection(suggestion: FloatingSuggestion): 'Commands' | 'Skills' | 'Files' {
  if (suggestion.kind === 'slash-command') return 'Commands';
  if (suggestion.kind === 'slash-skill') return 'Skills';
  return 'Files';
}

function ComposerSuggestionMenu({
  suggestions,
  selectedIndex,
  anchorRect,
  onSelect,
  onHover,
}: {
  suggestions: FloatingSuggestion[];
  selectedIndex: number;
  anchorRect: DOMRect | null;
  onSelect: (suggestion: FloatingSuggestion) => void;
  onHover: (index: number) => void;
}) {
  if (suggestions.length === 0 || !anchorRect || typeof document === 'undefined') return null;
  const menuLabel = suggestions[0]?.kind === 'file' ? 'Files' : 'Commands & Skills';
  const distinctSections = new Set(suggestions.map(suggestionSection));
  const showSectionHeaders = distinctSections.size > 1;
  const viewportWidth = window.innerWidth || anchorRect.width;
  const viewportHeight = window.innerHeight || anchorRect.bottom;
  const left = Math.max(8, Math.min(anchorRect.left, viewportWidth - 8));
  const width = Math.max(180, Math.min(Math.max(260, anchorRect.width), viewportWidth - left - 8));
  const bottom = Math.max(8, viewportHeight - anchorRect.top + 8);
  const maxHeight = Math.max(96, Math.min(288, anchorRect.top - 16));

  return createPortal(
    <div
      className="cairnly-composer-suggestion-menu fixed z-[9999] overflow-y-auto rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-xl"
      style={{ left, bottom, width, maxHeight }}
      role="listbox"
      aria-label={menuLabel}
    >
      <div className="flex items-center gap-1.5 border-b border-border/60 px-2 py-1.5 text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
        {suggestions[0]?.kind === 'file' ? <AtSign size={12} aria-hidden /> : <Zap size={12} aria-hidden />}
        <span>{menuLabel}</span>
      </div>
      {suggestions.map((suggestion, index) => {
        const selected = index === selectedIndex;
        const section = suggestionSection(suggestion);
        const previousSection = index > 0 ? suggestionSection(suggestions[index - 1]) : null;
        const isSectionStart = showSectionHeaders && section !== previousSection;
        const RowIcon = suggestion.kind === 'file'
          ? FileText
          : suggestion.kind === 'slash-command'
            ? ChevronRight
            : Zap;
        return (
          <div key={suggestion.key}>
            {isSectionStart && (
              <div className="px-2 pt-1.5 pb-0.5 text-[10px] font-medium uppercase tracking-[0.16em] text-muted-foreground/70">
                {section}
              </div>
            )}
            <button
              type="button"
              role="option"
              aria-selected={selected}
              className={cn(
                'grid w-full grid-cols-[auto_auto_1fr] items-center gap-x-2 rounded-md px-2 py-1.5 text-left text-xs',
                selected ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/70',
              )}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => onHover(index)}
              onClick={() => onSelect(suggestion)}
            >
              <RowIcon size={13} className="shrink-0 text-muted-foreground" aria-hidden />
              <span className="max-w-[12rem] truncate font-mono font-semibold text-foreground">
                {suggestion.label}
              </span>
              <span className="truncate text-muted-foreground">{suggestion.description}</span>
            </button>
          </div>
        );
      })}
    </div>,
    document.body,
  );
}

export function RichComposer({
  view,
  input,
  focusRequestKey = 0,
  historyMessages = [],
  onInputChange,
  onSubmitPrompt,
  onStopStreaming,
  onSetComposerPreferences,
  onSearchWorkspaceFiles,
}: RichComposerProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [historyDraft, setHistoryDraft] = useState('');
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const [suggestionAnchorRect, setSuggestionAnchorRect] = useState<DOMRect | null>(null);
  const [dismissedSuggestionInput, setDismissedSuggestionInput] = useState<string | null>(null);
  const chat = view.chat;
  const composerUi = useMemo(() => buildComposerUiModel(view), [view]);
  const contextIndicator = useMemo(() => buildContextIndicatorModel(view), [view]);
  const slashSuggestions = useMemo(
    () => buildSlashCommandUiSuggestions(input, view.installedSkills),
    [input, view.installedSkills],
  );
  const slashTrigger = useMemo(() => findTrailingSlashCommandTrigger(input), [input]);
  const fileMention = useMemo(() => findTrailingFileMention(input), [input]);
  const fileSuggestions = useMemo<FloatingSuggestion[]>(() => {
    if (!fileMention) return [];
    return view.workspaceFileSuggestions.slice(0, 10).map((file) => ({
      kind: 'file' as const,
      key: file.path,
      label: `@${file.label}`,
      description: file.kind === 'directory' ? 'Directory' : file.path,
      path: file.path,
    }));
  }, [fileMention, view.workspaceFileSuggestions]);
  const showSlashSuggestions = slashSuggestions.length > 0;
  const rawFloatingSuggestions = useMemo<FloatingSuggestion[]>(() => {
    if (fileMention) {
      return fileSuggestions;
    }
    if (!showSlashSuggestions) {
      return [];
    }
    return slashSuggestions.map((suggestion) => {
      if (suggestion.kind === 'command') {
        return {
          kind: 'slash-command' as const,
          key: `command:${suggestion.value}`,
          label: suggestion.label,
          description: suggestion.description,
          value: suggestion.value,
          mode: suggestion.mode,
        };
      }
      return {
        kind: 'slash-skill' as const,
        key: `skill:${suggestion.value}`,
        label: suggestion.label,
        description: suggestion.description,
        value: suggestion.value,
      };
    });
  }, [fileMention, fileSuggestions, showSlashSuggestions, slashSuggestions]);
  const floatingSuggestions = dismissedSuggestionInput === input ? [] : rawFloatingSuggestions;
  const hasFloatingSuggestions = floatingSuggestions.length > 0;

  const blockReason = chat
    ? getOverrideBlockReason(chat.composer_preferences, true)
    : 'Chat is still loading.';
  const controlsDisabled = !chat || view.isBusy;
  const runtimeReady = view.runtimeStatus === 'ready';
  const toolsViewDisabled = !chat || !runtimeReady;
  const toolsMutationDisabled = controlsDisabled || !!blockReason;
  const llmSelectDisabled = controlsDisabled || !runtimeReady || view.llms.length === 0;
  // Agents no longer gate composer overrides, so they are never locked.
  const overridesLocked = false;

  useEffect(() => {
    resizeTextarea(textareaRef.current);
  }, [input]);

  const updateSuggestionAnchor = useCallback(() => {
    if (!hasFloatingSuggestions) {
      setSuggestionAnchorRect(null);
      return;
    }
    const rect = formRef.current?.getBoundingClientRect();
    setSuggestionAnchorRect(rect ?? null);
  }, [hasFloatingSuggestions]);

  useLayoutEffect(() => {
    updateSuggestionAnchor();
  }, [floatingSuggestions.length, input, updateSuggestionAnchor]);

  useEffect(() => {
    if (!hasFloatingSuggestions) return;
    updateSuggestionAnchor();
    window.addEventListener('resize', updateSuggestionAnchor);
    window.addEventListener('scroll', updateSuggestionAnchor, true);
    return () => {
      window.removeEventListener('resize', updateSuggestionAnchor);
      window.removeEventListener('scroll', updateSuggestionAnchor, true);
    };
  }, [hasFloatingSuggestions, updateSuggestionAnchor]);

  useEffect(() => {
    textareaRef.current?.focus();
  }, [focusRequestKey]);

  useEffect(() => {
    setSuggestionIndex(0);
    if (dismissedSuggestionInput !== null && dismissedSuggestionInput !== input) {
      setDismissedSuggestionInput(null);
    }
  }, [dismissedSuggestionInput, input, rawFloatingSuggestions.length]);

  useEffect(() => {
    if (historyIndex !== null && historyIndex >= historyMessages.length) {
      setHistoryIndex(null);
      setHistoryDraft('');
    }
  }, [historyIndex, historyMessages.length]);

  useEffect(() => {
    if (!fileMention || !runtimeReady) return;
    const timer = window.setTimeout(() => {
      onSearchWorkspaceFiles(fileMention.query);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [fileMention, onSearchWorkspaceFiles, runtimeReady]);

  useEffect(() => {
    if (!chat || !runtimeReady || view.llms.length === 0) return;
    if (isLlmIdInRegistry(view.llms, chat.composer_preferences.llm_id)) return;
    const nextLlmId = resolveValidLlmId(view.llms, chat.composer_preferences.llm_id);
    if (!nextLlmId || nextLlmId === chat.composer_preferences.llm_id) return;
    onSetComposerPreferences(
      buildNextComposerPreferences(chat.composer_preferences, {
        llm_id: nextLlmId,
      }),
    );
  }, [chat, onSetComposerPreferences, runtimeReady, view.llms]);

  function submitPrompt(): void {
    const prompt = input.trim();
    if (!prompt || view.isBusy || !runtimeReady) return;
    setHistoryIndex(null);
    setHistoryDraft('');
    onSubmitPrompt(prompt);
  }

  function replaceSlashTrigger(replacement: string): void {
    const trigger = slashTrigger ?? findTrailingSlashCommandTrigger(input);
    if (!trigger) return;
    const before = input.slice(0, trigger.start);
    setHistoryIndex(null);
    setHistoryDraft('');
    onInputChange(`${before}${replacement}`);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      resizeTextarea(textareaRef.current);
    });
  }

  function applySlashSuggestion(suggestion: Extract<FloatingSuggestion, { kind: 'slash-command' | 'slash-skill' }>): void {
    if (suggestion.kind === 'slash-command') {
      if (chat) {
        onSetComposerPreferences(
          buildNextComposerPreferences(chat.composer_preferences, {
            mode: suggestion.mode,
          }),
        );
      }
      replaceSlashTrigger('');
      return;
    }
    replaceSlashTrigger(suggestion.value);
  }

  function applyFileSuggestion(file: WorkspaceFileSuggestion): void {
    if (!fileMention) return;
    const before = input.slice(0, fileMention.start);
    const next = `${before}@${file.path} `;
    setHistoryIndex(null);
    setHistoryDraft('');
    onInputChange(next);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      resizeTextarea(textareaRef.current);
    });
  }

  function selectFloatingSuggestion(suggestion: FloatingSuggestion | undefined): void {
    if (!suggestion) return;
    if (suggestion.kind === 'slash-command' || suggestion.kind === 'slash-skill') {
      applySlashSuggestion(suggestion);
      return;
    }
    applyFileSuggestion({ path: suggestion.path, label: suggestion.path, kind: 'file' });
  }

  function recallHistory(direction: 'older' | 'newer'): boolean {
    if (historyMessages.length === 0 || showSlashSuggestions) return false;
    if (direction === 'older') {
      if (historyIndex === null && input.trim()) return false;
      const nextIndex = historyIndex === null
        ? historyMessages.length - 1
        : Math.max(historyIndex - 1, 0);
      if (historyIndex === null) {
        setHistoryDraft(input);
      }
      setHistoryIndex(nextIndex);
      onInputChange(historyMessages[nextIndex] ?? '');
      return true;
    }

    if (historyIndex === null) return false;
    const nextIndex = historyIndex + 1;
    if (nextIndex >= historyMessages.length) {
      setHistoryIndex(null);
      onInputChange(historyDraft);
      setHistoryDraft('');
      return true;
    }
    setHistoryIndex(nextIndex);
    onInputChange(historyMessages[nextIndex] ?? '');
    return true;
  }

  function selectMode(serviceId: string): void {
    if (!chat) return;
    onSetComposerPreferences(
      resetComposerPreferencesForService(chat.composer_preferences, serviceId),
    );
  }

  function selectLlm(llmId: string): void {
    if (!chat) return;
    onSetComposerPreferences(
      buildNextComposerPreferences(chat.composer_preferences, {
        llm_id: llmId === '__default__' ? null : llmId,
      }),
    );
  }

  function toggleTool(serverId: string, checked: boolean): void {
    if (!chat) return;
    onSetComposerPreferences(toggleExtraToolServer(chat.composer_preferences, serverId, checked));
  }

  function toggleMcpTool(server: { server_id: string }, checked: boolean): void {
    if (!chat) return;
    const fullServer = view.mcpServers.find((candidate) => candidate.server_id === server.server_id) ?? {
      server_id: server.server_id,
      display_name: server.server_id,
    };
    onSetComposerPreferences(toggleMcpToolServer(chat.composer_preferences, fullServer, checked));
  }

  const selectedService = chat?.composer_preferences.mode ?? DEFAULT_MODE_ID;
  const selectedLlmId = chat?.composer_preferences.llm_id ?? resolveDefaultLlmId(view.llms) ?? '__default__';
  const staticModeOptions = Object.entries(DESKTOP_MODE_LABELS);
  const staticModeIds = new Set(staticModeOptions.map(([modeId]) => modeId));

  return (
    <form
      ref={formRef}
      className={cn(
        'cairnly-chat-composer-panel',
        'relative flex flex-col overflow-visible rounded-lg border border-border bg-background',
        'shadow-sm transition-all duration-200 focus-within:border-ring/50 focus-within:shadow-md',
      )}
      onSubmit={(e) => {
        e.preventDefault();
        submitPrompt();
      }}
    >
      <div className="px-3 pt-2">
        <ContextChips
          composerUi={composerUi}
          disabled={toolsMutationDisabled}
          overridesLocked={overridesLocked}
          onRemoveExtraTool={(id) => toggleTool(id, false)}
        />
      </div>

      <textarea
        ref={textareaRef}
        value={input}
        onChange={(e) => {
          setHistoryIndex(null);
          setHistoryDraft('');
          onInputChange(e.target.value);
          resizeTextarea(e.target);
        }}
        onKeyDown={(e) => {
          if (hasFloatingSuggestions && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            setSuggestionIndex((current) => {
              const direction = e.key === 'ArrowDown' ? 1 : -1;
              const count = floatingSuggestions.length;
              return (current + direction + count) % count;
            });
            return;
          }
          if (hasFloatingSuggestions && e.key === 'Tab') {
            e.preventDefault();
            selectFloatingSuggestion(floatingSuggestions[suggestionIndex] ?? floatingSuggestions[0]);
            return;
          }
          if (hasFloatingSuggestions && e.key === 'Escape') {
            e.preventDefault();
            setDismissedSuggestionInput(input);
            return;
          }
          if (hasFloatingSuggestions && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            selectFloatingSuggestion(floatingSuggestions[suggestionIndex] ?? floatingSuggestions[0]);
            return;
          }
          if (e.key === 'ArrowUp' && recallHistory('older')) {
            e.preventDefault();
            return;
          }
          if (e.key === 'ArrowDown' && recallHistory('newer')) {
            e.preventDefault();
            return;
          }
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          submitPrompt();
        }}
        placeholder={view.isBusy ? 'Assistant is responding...' : 'Message...'}
        disabled={!runtimeReady}
        className="cairnly-chat-composer-input w-full min-h-[48px] max-h-[160px] resize-none border-0 bg-transparent px-3 py-2 text-foreground text-inherit leading-[1.4] outline-none placeholder:text-muted-foreground focus:outline-none disabled:opacity-70"
      />

      <ComposerSuggestionMenu
        suggestions={floatingSuggestions}
        selectedIndex={Math.min(suggestionIndex, Math.max(0, floatingSuggestions.length - 1))}
        anchorRect={suggestionAnchorRect}
        onHover={setSuggestionIndex}
        onSelect={selectFloatingSuggestion}
      />

      <div className="cairnly-chat-composer-toolbar flex items-center justify-between gap-2 px-2 py-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 overflow-visible">
          {/* Mode selector */}
          <Select
            value={selectedService}
            onValueChange={selectMode}
            disabled={controlsDisabled || !runtimeReady}
          >
            <SelectTrigger
              className={cn(
                'h-7 w-auto max-w-[15rem] gap-2 rounded-md border-transparent bg-transparent px-2 py-0 text-xs leading-none text-foreground shadow-none hover:bg-accent/35 focus:ring-0 data-[state=open]:bg-accent/50 [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0',
                controlsDisabled && 'opacity-55',
              )}
              aria-label="Select mode"
            >
              <div className="flex min-w-0 items-center gap-1.5 leading-none">
                <Bot size={14} className="shrink-0 text-muted-foreground" />
                <span className="inline-flex items-center text-[10px] uppercase leading-none tracking-[0.18em] text-muted-foreground/70">
                  Mode
                </span>
                <span className="inline-flex max-w-[8rem] items-center truncate leading-none">
                  {composerUi.selectedServiceLabel}
                </span>
              </div>
            </SelectTrigger>
            <SelectContent className="max-h-72 rounded-xl border-border/60 p-1 shadow-xl">
              {staticModeOptions.map(([modeId, label]) => (
                <SelectItem key={modeId} value={modeId}>
                  {label}
                </SelectItem>
              ))}
              {view.models
                .filter((model) => model.id !== 'auto' && !staticModeIds.has(model.id))
                .map((model) => (
                  <SelectItem key={model.id} value={model.id}>
                    {sanitizeRuntimeDisplayText(model.name || model.id)}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>

          {/* LLM selector */}
          <Select
            value={selectedLlmId}
            onValueChange={selectLlm}
            disabled={llmSelectDisabled}
          >
            <SelectTrigger
              className={cn(
                'h-7 w-auto max-w-[16rem] gap-2 rounded-md border-transparent bg-transparent px-2 py-0 text-xs leading-none text-foreground shadow-none hover:bg-accent/35 focus:ring-0 data-[state=open]:bg-accent/50 [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0',
                llmSelectDisabled && 'opacity-55',
              )}
              aria-label="Select model"
            >
              <div className="flex min-w-0 items-center gap-1.5 leading-none">
                <Cpu size={14} className="shrink-0 text-muted-foreground" />
                <span className="inline-flex items-center text-[10px] uppercase leading-none tracking-[0.18em] text-muted-foreground/70">
                  LLM
                </span>
                <span className="inline-flex max-w-[9rem] items-center truncate leading-none">
                  {composerUi.selectedLlmLabel}
                </span>
              </div>
            </SelectTrigger>
            <SelectContent className="max-h-72 rounded-xl border-border/60 p-1 shadow-xl">
              {view.llms.length === 0 && (
                <SelectItem value="__default__" disabled>Loading models</SelectItem>
              )}
              {view.llms.map((llm) => (
                <SelectItem key={llm.llm_id} value={llm.llm_id}>
                  {llm.display_name || llm.model_name || llm.llm_id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Tools popover */}
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                className={cn(
                  controlButtonClass,
                  toolsViewDisabled && 'opacity-60 pointer-events-none',
                )}
                aria-disabled={toolsViewDisabled}
                aria-label="Tools & skills"
                title="Tools & skills"
              >
                <SlidersHorizontal size={14} className="text-muted-foreground" />
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" className="w-[min(320px,75vw)] grid gap-2 p-2.5">
              {blockReason && (
                <div className="text-[10px] text-muted-foreground italic px-1">
                  {blockReason}
                </div>
              )}
              {composerUi.builtInToolServers.length > 0 && (
                <div className="grid gap-1.5">
                  <div className="flex items-center gap-1 text-muted-foreground text-[0.8em] font-semibold tracking-wider uppercase">
                    Built-in tools
                    <InfoIcon tooltip="Core tools provided by the mode for code search, file operations, and more." />
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {composerUi.builtInToolServers.map((server) => (
                      <Badge key={server.server_id} variant="muted" className="text-[0.7em] rounded-full">
                        {server.display_name || server.server_id}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              {composerUi.workspaceLocalTools.length > 0 && (
                <div className="grid gap-1.5">
                  <div className="flex items-center gap-1 text-muted-foreground text-[0.8em] font-semibold tracking-wider uppercase">
                    Workspace tools
                    <InfoIcon tooltip="Tools discovered from your workspace configuration (e.g. MCP servers defined in project files)." />
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {composerUi.workspaceLocalTools.map((tool) => (
                      <Badge
                        key={tool.alias || tool.name}
                        variant="muted"
                        className="text-[0.7em] rounded-full"
                        title={tool.description || tool.name}
                      >
                        {tool.alias || tool.name}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              {view.installedSkills.length > 0 && (
                <div className="grid gap-1.5">
                  <div className="flex items-center gap-1 text-muted-foreground text-[0.8em] font-semibold tracking-wider uppercase">
                    Skills
                    <InfoIcon tooltip="Installed runtime skills available as slash prompts in this workspace." />
                  </div>
                  <div className="grid gap-1">
                    {view.installedSkills.map((skill) => (
                      <div
                        key={`${skill.scope}-${skill.name}`}
                        className="grid gap-0.5 rounded-lg px-2.5 py-1.5 text-[11px]"
                      >
                        <span className="font-semibold text-foreground truncate">/{skill.name}</span>
                        <span className="text-[10px] text-muted-foreground truncate">
                          {skill.description || skill.scope || 'Installed runtime skill'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid gap-1.5">
                <div className="flex items-center gap-1 text-muted-foreground text-[0.8em] font-semibold tracking-wider uppercase">
                  Extra tools
                  <InfoIcon tooltip="Additional MCP tool servers you can enable or disable for this chat." />
                </div>
                {composerUi.extraToolOptions.length === 0 ? (
                  <p className="m-0 text-muted-foreground text-[0.85em]">No extra tools available.</p>
                ) : (
                  <div className="grid gap-1">
                    {composerUi.extraToolOptions.map((server) => (
                      <ToolCheck
                        key={server.server_id}
                        label={server.display_name || server.server_id}
                        subtitle={server.server_id}
                        checked={chat ? isMcpServerEnabledByPreferences(chat.composer_preferences, server) : false}
                        disabled={toolsMutationDisabled}
                        onChange={(checked) => toggleMcpTool(server, checked)}
                      />
                    ))}
                  </div>
                )}
              </div>
            </PopoverContent>
          </Popover>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {contextIndicator && <ContextIndicatorPill model={contextIndicator} />}
          {view.isBusy ? (
            <button
              type="button"
              title="Stop generating"
              onClick={onStopStreaming}
              className={cn(
                'flex items-center justify-center',
                'h-7 rounded-lg px-2.5 shrink-0',
                'bg-destructive text-destructive-foreground',
                'transition-all hover:brightness-110',
              )}
            >
              <Square size={14} />
            </button>
          ) : (
            <button
              type="submit"
              title={blockReason || 'Send prompt'}
              disabled={!runtimeReady || !input.trim()}
              className={cn(
                'flex items-center justify-center',
                'h-7 rounded-lg px-2.5 shrink-0',
                input.trim() ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground',
                'transition-all hover:brightness-110',
                'disabled:opacity-40 disabled:pointer-events-none',
              )}
            >
              <ArrowUp size={16} />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
