/**
 * Wires one `LexicalTypeaheadMenuPlugin` per trigger. Each instance owns
 * its own popover lifecycle, keyboard nav, and node-insertion logic.
 * Boundary handling (no `@` inside emails, no `/` inside URLs) lives in
 * each trigger's `triggerFn`.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import {
  LexicalTypeaheadMenuPlugin,
  MenuOption,
} from '@lexical/react/LexicalTypeaheadMenuPlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import type { LexicalEditor } from 'lexical';
import {
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_RIGHT_COMMAND,
  type TextNode,
} from 'lexical';
import {
  AtSignIcon,
  ChevronRightIcon,
  FileCode2Icon,
  FolderIcon,
  ZapIcon,
  BotMessageSquareIcon,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { Kbd } from '@/ui/kbd';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import { queryKeys } from '@/lib/query-keys';
import type { ComposerPreferences, SkillInfo } from 'cairnly-runtime-bindings/types';

import {
  SLASH_TRIGGER,
  PATH_TRIGGER,
  consumeSlashTriggerText,
  replaceSlashTriggerText,
  drillIntoFolderText,
  filterPathSuggestions,
  filterSlashSuggestions,
  insertPathChip,
  insertBotChip,
  filterBotSuggestions,
  type BotMention,
  insertSkillChip,
  insertPromptToken,
  type SlashPrompt,
  type SuggestionItem,
  type SuggestionKind,
  type Trigger,
} from '../triggers';
import type { SlashCommand } from '../commands';
import { derivePathSuggestions, useWorkspacePathIndex } from '../../hooks/use-workspace-path-index';
import { composerAttachmentProps } from '@/features/chat/components/composer-attachment';

class SuggestionMenuOption extends MenuOption {
  item: SuggestionItem;
  constructor(item: SuggestionItem) {
    super(item.id);
    this.item = item;
  }
}

// ---------------------------------------------------------------------------
// Per-composer picker-open tracking
// ---------------------------------------------------------------------------
//
// The submit-on-Enter handler in ComposerEditor lives at HIGH priority so it
// beats RichTextPlugin's EDITOR-priority Enter (which would insert a new
// paragraph). But we still want the typeahead (LOW priority) to claim Enter
// when its menu is **visibly** open. We can't use LexicalTypeaheadMenuPlugin's
// `onOpen` / `onClose` callbacks for that: `onClose` only fires when the
// internal `resolution` flips back to `null` (i.e., the trigger regex stops
// matching). If the user types `@xyzzz` with no matching paths,
// `options.length === 0`, `menuRenderFn` returns `null`, the popover is
// invisible — but the typeahead keeps resolution non-null and never fires
// `onClose`. A module-level counter driven by those callbacks therefore
// latches "open" and blocks Enter forever (and leaks across composers).
//
// Instead we tie a counter to the actual `SuggestionList` render: the body
// only mounts when `options.length > 0`, so its mount/unmount lifecycle is
// the exact signal we want. The counter lives on a ref inside a per-composer
// context so two composers shown side-by-side (Dockview split) never share
// state.

type PickerState = {
  /** Read at Enter-time. True iff this composer is showing >=1 popover. */
  active: () => boolean;
  /** Bump the counter, returning a cleanup that decrements it. */
  bump: () => () => void;
};

const PickerStateContext = createContext<PickerState | null>(null);

/** Docked in the composer's drawer slot: attached to its top edge, hanging free above it. */
const drawerAttachment = composerAttachmentProps({ edge: 'top', tucked: false, elevated: true });

export function ComposerPickerProvider({ children }: { children: ReactNode }) {
  const countRef = useRef(0);
  // Stable value: consumers call methods, the ref mutates, no re-render
  // triggered for context consumers (which is what we want — Enter-time
  // reads via `active()`).
  const value = useMemo<PickerState>(
    () => ({
      active: () => countRef.current > 0,
      bump: () => {
        countRef.current += 1;
        return () => {
          countRef.current = Math.max(0, countRef.current - 1);
        };
      },
    }),
    [],
  );
  return (
    <PickerStateContext.Provider value={value}>
      {children}
    </PickerStateContext.Provider>
  );
}

/**
 * Returns a getter the Enter handler can call without subscribing. Outside a
 * provider, returns a constant `false` (safe default for standalone tests).
 */
export function useIsComposerPickerOpen(): () => boolean {
  const ctx = useContext(PickerStateContext);
  return ctx?.active ?? (() => false);
}

export function TriggerPickerPlugin({
  bots = [],
  onBotsOpen,
  commands,
  skills,
  prompts,
  workspaceId,
  updatePreferences,
}: {
  bots?: readonly BotMention[];
  onBotsOpen?: () => void;
  commands: readonly SlashCommand[];
  skills: SkillInfo[];
  prompts: SlashPrompt[];
  workspaceId: string | null;
  updatePreferences: (patch: Partial<ComposerPreferences>) => void;
}) {
  return (
    <>
      <SlashTriggerPlugin
        commands={commands}
        skills={skills}
        prompts={prompts}
        workspaceId={workspaceId}
        updatePreferences={updatePreferences}
      />
      <PathTriggerPlugin workspaceId={workspaceId} bots={bots} onBotsOpen={onBotsOpen} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Slash trigger (commands + skills, sectioned)
// ---------------------------------------------------------------------------

function SlashTriggerPlugin({
  workspaceId,
  commands,
  skills,
  prompts,
  updatePreferences,
}: {
  workspaceId: string | null;
  commands: readonly SlashCommand[];
  skills: SkillInfo[];
  prompts: SlashPrompt[];
  updatePreferences: (patch: Partial<ComposerPreferences>) => void;
}) {
  const [editor] = useLexicalComposerContext();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState<string | null>(null);
  const { t } = useTranslation('chat');

  const localizedCommands = useMemo(
    () => commands.map((command) => {
      const descriptionKey = commandDescriptionKey(command.id);
      return descriptionKey
        ? { ...command, description: t(descriptionKey) }
        : command;
    }),
    [commands, t],
  );

  const options = useMemo(() => {
    return filterSlashSuggestions({ commands: localizedCommands, skills, prompts }, query ?? '').map(
      (item) => new SuggestionMenuOption(item),
    );
  }, [localizedCommands, skills, prompts, query]);

  const handlePromptMenuOpen = useCallback(() => {
    void queryClient.invalidateQueries({
      predicate: q => q.queryKey[0] === 'workspacePrompts' && q.queryKey[2] === workspaceId,
    });
  }, [queryClient, workspaceId]);

  const onSelectOption = useCallback(
    (
      option: SuggestionMenuOption,
      matchedTextNode: TextNode | null,
      closeMenu: () => void,
    ) => {
      const { item } = option;
      if (item.kind === 'command' && item.command) {
        if (item.command.insertText) {
          // A command that takes an argument: put it back in the editor and
          // let the user finish typing. Nothing runs yet.
          replaceSlashTriggerText(editor, matchedTextNode, item.command.insertText);
        } else {
          // Side effect: remove the `/foo` literal, run the command. Caret
          // stays at the deletion point so the user keeps typing their
          // actual message before submitting.
          consumeSlashTriggerText(editor, matchedTextNode);
          item.command.apply({ updatePreferences });
        }
      } else if (item.kind === 'prompt') {
        insertPromptToken(editor, item, matchedTextNode);
      } else if (item.kind === 'skill') {
        insertSkillChip(editor, item, matchedTextNode);
      }
      closeMenu();
    },
    [editor, updatePreferences],
  );

  return (
    <LexicalTypeaheadMenuPlugin<SuggestionMenuOption>
      options={options}
      onQueryChange={setQuery}
      onSelectOption={onSelectOption}
      onOpen={handlePromptMenuOpen}
      triggerFn={SLASH_TRIGGER.triggerFn}
      menuRenderFn={renderMenu(SLASH_TRIGGER, editor)}
    />
  );
}

// ---------------------------------------------------------------------------
// Path trigger
// ---------------------------------------------------------------------------

function PathTriggerPlugin({
  workspaceId,
  bots,
  onBotsOpen,
}: {
  workspaceId: string | null;
  bots: readonly BotMention[];
  onBotsOpen?: () => void;
}) {
  const [editor] = useLexicalComposerContext();
  const queryClient = useQueryClient();
  const [query, setQuery] = useState<string | null>(null);
  // A bare @ has an empty query; null means the picker is inactive. Detaching
  // the query when it closes also stops pending retries and recovery polling.
  const index = useWorkspacePathIndex(query === null ? null : workspaceId);

  // Refresh once per opening, while sharing cached paths with Quick Open.
  const handlePathMenuOpen = useCallback(() => {
    onBotsOpen?.();
    if (workspaceId) {
      queryClient.invalidateQueries({
        queryKey: queryKeys.workspaceFileIndex(workspaceId, false),
      });
    }
  }, [queryClient, workspaceId, onBotsOpen]);
  const handlePathMenuClose = useCallback(() => setQuery(null), []);

  // Track the last key pressed so onSelectOption can tell Enter ("select
  // as chip") from Tab / ArrowRight ("drill into folder"). Captured at
  // window level because typeahead's `onSelectOption` doesn't tell us
  // which key triggered it.
  const lastKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      lastKeyRef.current = e.key;
    };
    window.addEventListener('keydown', handler, { capture: true });
    return () => window.removeEventListener('keydown', handler, { capture: true });
  }, []);

  // Live snapshot of picker state for the ArrowRight handler.
  const pickerStateRef = useRef<{
    selectedIndex: number | null;
    options: SuggestionMenuOption[];
    selectOptionAndCleanUp: ((opt: SuggestionMenuOption) => void) | null;
  }>({ selectedIndex: null, options: [], selectOptionAndCleanUp: null });

  // ArrowRight on the picker: if the highlighted row is a folder, drill in.
  // Otherwise fall through so the caret moves naturally. Registered at
  // HIGH priority so we beat Lexical's default arrow-right caret movement.
  useEffect(() => {
    return editor.registerCommand(
      KEY_ARROW_RIGHT_COMMAND,
      (event) => {
        const { selectedIndex, options, selectOptionAndCleanUp } = pickerStateRef.current;
        if (selectedIndex == null || !selectOptionAndCleanUp) return false;
        const option = options[selectedIndex];
        if (!option || option.item.kind !== 'folder') return false;
        if (event) event.preventDefault();
        // Force lastKey so onSelectOption picks the drill branch even
        // though the actual keydown was ArrowRight (not Tab/Enter).
        lastKeyRef.current = 'ArrowRight';
        selectOptionAndCleanUp(option);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  const options = useMemo(() => {
    const suggestions = derivePathSuggestions(index.data?.paths ?? [], query ?? '', 50);
    return [...filterBotSuggestions(bots, query ?? ''), ...filterPathSuggestions(suggestions, query ?? '')].map(
      (item) => new SuggestionMenuOption(item),
    );
  }, [index.data?.paths, query, bots]);

  const onSelectOption = useCallback(
    (
      option: SuggestionMenuOption,
      matchedTextNode: TextNode | null,
      closeMenu: () => void,
    ) => {
      const key = lastKeyRef.current;
      const drill =
        option.item.kind === 'folder' && (key === 'Tab' || key === 'ArrowRight');
      if (option.item.kind === 'bot') {
        insertBotChip(editor, option.item, matchedTextNode);
      } else if (drill) {
        drillIntoFolderText(editor, option.item.id, matchedTextNode);
      } else {
        insertPathChip(editor, option.item, matchedTextNode);
      }
      closeMenu();
    },
    [editor],
  );

  return (
    <LexicalTypeaheadMenuPlugin<SuggestionMenuOption>
      options={options}
      onQueryChange={setQuery}
      onSelectOption={onSelectOption}
      onOpen={handlePathMenuOpen}
      onClose={handlePathMenuClose}
      triggerFn={PATH_TRIGGER.triggerFn}
      menuRenderFn={(anchorRef, props) => {
        // Snapshot for the ArrowRight handler above. menuRenderFn re-runs on
        // every selection change so the ref stays current.
        pickerStateRef.current = {
          selectedIndex: props.selectedIndex,
          options: props.options,
          selectOptionAndCleanUp: props.selectOptionAndCleanUp,
        };
        return renderMenu(PATH_TRIGGER, editor)(anchorRef, props);
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// Popover UI
// ---------------------------------------------------------------------------

/**
 * Where the menu docks: the drawer slot on top of the composer card, when the
 * card has one (T3 Code's attached drawer). Without it (the expanded
 * composer) the menu floats at the caret instead.
 */
function drawerSlotFor(editor: LexicalEditor): HTMLElement | null {
  return editor.getRootElement()?.closest('[data-composer-drawer-host]')
    ?.querySelector<HTMLElement>('[data-composer-drawer-slot]') ?? null;
}

function renderMenu(trigger: Trigger, editor: LexicalEditor) {
  return (
    anchorRef: { current: HTMLElement | null },
    {
      selectedIndex,
      selectOptionAndCleanUp,
      setHighlightedIndex,
      options,
    }: {
      selectedIndex: number | null;
      selectOptionAndCleanUp: (opt: SuggestionMenuOption) => void;
      setHighlightedIndex: (index: number) => void;
      options: SuggestionMenuOption[];
    },
  ) =>
    anchorRef.current && options.length > 0
      ? createPortal(
          <SuggestionList
            drawer={drawerSlotFor(editor) !== null}
            label={trigger.pickerLabel}
            triggerKind={trigger.kind}
            options={options}
            selectedIndex={selectedIndex}
            onSelect={selectOptionAndCleanUp}
            onHover={setHighlightedIndex}
          />,
          drawerSlotFor(editor) ?? anchorRef.current,
        )
      : null;
}

/**
 * Render `text` with the characters at `positions - offset` rendered in
 * primary color / bold. Used for fzf match highlights in picker rows.
 *
 * `positions` are indices into some larger string (e.g. the full path);
 * `offset` shifts them so we can highlight a substring (the basename) of
 * that larger string. Indices that don't fall within `[0, text.length)`
 * after subtracting `offset` are ignored.
 */
function HighlightedText({
  text,
  positions,
  offset = 0,
}: {
  text: string;
  positions?: Set<number>;
  offset?: number;
}) {
  if (!positions || positions.size === 0) return <>{text}</>;
  const chars: React.ReactNode[] = [];
  for (let i = 0; i < text.length; i++) {
    const absIdx = i + offset;
    if (positions.has(absIdx)) {
      chars.push(
        <span key={i} className="text-primary font-semibold">
          {text[i]}
        </span>,
      );
    } else {
      chars.push(<span key={i}>{text[i]}</span>);
    }
  }
  return <>{chars}</>;
}

function ShortcutHint({ k, desc }: { k: string; desc: string }) {
  return (
    <span className="inline-flex items-baseline gap-1">
      <Kbd>{k}</Kbd>
      <span>{desc}</span>
    </span>
  );
}

/**
 * Section the picker rows under inert `Commands` / `Skills` / `Files`
 * headers, computed from each row's `kind`. The slash picker normally
 * shows both Commands and Skills; the path picker shows a single Files
 * section (folders + files intermixed, no header rendered when the only
 * section is "Files").
 */
type SuggestionSectionKey = 'picker_commands' | 'picker_prompts' | 'picker_skills' | 'picker_files' | 'picker_bots';

function sectionFor(kind: SuggestionKind): SuggestionSectionKey {
  if (kind === 'command') return 'picker_commands';
  if (kind === 'prompt') return 'picker_prompts';
  if (kind === 'skill') return 'picker_skills';
  if (kind === 'bot') return 'picker_bots';
  return 'picker_files';
}

function commandDescriptionKey(id: string): string | null {
  if (id === 'mode/edit') return 'command_desc_ask_permission';
  if (id === 'chat/compact') return 'command_desc_compact';
  if (id === 'mode/plan') return 'command_desc_plan_mode';
  if (id === 'mode/dangerous-edit') return 'command_desc_bypass_permission';
  return null;
}

function SuggestionList({
  drawer,
  label,
  triggerKind,
  options,
  selectedIndex,
  onSelect,
  onHover,
}: {
  /** Docked on the composer as a full-width drawer, not floating at the caret. */
  drawer: boolean;
  label: string;
  triggerKind: 'slash' | 'path';
  options: SuggestionMenuOption[];
  selectedIndex: number | null;
  onSelect: (opt: SuggestionMenuOption) => void;
  onHover: (index: number) => void;
}) {
  const { t } = useTranslation('chat');
  const HeaderIcon = triggerKind === 'slash' ? ZapIcon : AtSignIcon;
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pickerCtx = useContext(PickerStateContext);
  const headerLabel = triggerKind === 'slash' ? t('picker_commands_skills') : t('picker_files_bots');

  // Tell the composer's Enter handler that a popover is currently visible.
  // `SuggestionList` only ever mounts when `options.length > 0`, so this
  // tracks the actual visible state — not the typeahead's internal
  // resolution which stays "open" even when no rows render.
  useEffect(() => pickerCtx?.bump(), [pickerCtx]);

  useEffect(() => {
    if (selectedIndex == null) return;
    const el = itemRefs.current[selectedIndex];
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  const highlightedIsFolder =
    selectedIndex != null && options[selectedIndex]?.item.kind === 'folder';

  // Whether to render section dividers. We only divide when there are at
  // least two distinct sections among the visible rows — a slash picker
  // showing only Skills (no commands matched the query) doesn't need a
  // header above the only section.
  const distinctSections = new Set(options.map((o) => sectionFor(o.item.kind)));
  const showSectionHeaders = distinctSections.size > 1;

  return (
    <div
      {...(drawer ? drawerAttachment : {})}
      className={drawer
        ? cn(drawerAttachment.className, 'w-full overflow-hidden')
        : cn(MENU_SURFACE_CLASS, 'relative z-50 w-md max-w-[calc(100vw-2rem)] overflow-hidden')}
      data-composer-drawer={drawer || undefined}
      // `relative z-50` is what keeps the sidebar from covering this menu.
      // Lexical appends its anchor to `document.body` with `position:
      // absolute` and no z-index, and when the composer is narrower than the
      // menu Lexical pulls the menu left to fit the composer's right edge -
      // far enough left to reach under the sidebar, which is `fixed ... z-10`
      // and so paints over it. The menu is then cut off at the sidebar's edge
      // with no sign of why.
      //
      // z-50 matches every other floating surface in the app (popover,
      // dropdown-menu, tooltip, select, dialog); this is the only hand-rolled
      // one, which is how it ended up as the only one without it. `relative`
      // is required, not decoration: this element is otherwise unpositioned -
      // the transform below is not positioning - and z-index has no effect on
      // an unpositioned element, so `z-50` alone leaves it just as hidden.
      //
      // Lexical anchors the popup at the caret. The composer always sits at
      // the bottom of the chat panel, so render the menu above the caret
      // (its own height + a small gap) rather than below where it would
      // overflow the viewport.
      style={drawer ? undefined : { transform: 'translateY(calc(-100% - 1.5rem))' }}
    >
      {!drawer && (
      <div className="flex items-center gap-1.5 border-b border-border/60 px-3 py-1.5">
        <HeaderIcon className="h-3 w-3 text-muted-foreground" />
        <span className="text-xs uppercase tracking-wider text-muted-foreground font-medium">
          {headerLabel || label}
        </span>
        <span className="ml-auto text-xs text-muted-foreground">
          <ShortcutHint k="↑↓" desc={t('picker_hint_navigate')} />
          <span className="px-1.5">·</span>
          <ShortcutHint k="↵" desc={t('picker_hint_select')} />
          {highlightedIsFolder && (
            <>
              <span className="px-1.5">·</span>
              <ShortcutHint k="→ / ⇥" desc={t('picker_hint_open')} />
            </>
          )}
          <span className="px-1.5">·</span>
          <ShortcutHint k="esc" desc={t('picker_hint_cancel')} />
        </span>
      </div>
      )}
      <div className={cn('overflow-y-auto p-1.5', drawer ? 'max-h-72' : 'max-h-80')}>
        {options.map((option, i) => {
          const section = sectionFor(option.item.kind);
          const prevSection =
            i > 0 ? sectionFor(options[i - 1].item.kind) : null;
          const isSectionStart = showSectionHeaders && section !== prevSection;

          const RowIcon =
            option.item.kind === 'bot'
              ? BotMessageSquareIcon
              : option.item.kind === 'folder'
              ? FolderIcon
              : option.item.kind === 'file'
                ? FileCode2Icon
                : option.item.kind === 'command'
                  ? ChevronRightIcon
                  : (option.item.kind === 'skill' || option.item.kind === 'prompt')
                    ? ZapIcon
                    : null;
          // For paths: fzf matched against the full id; primary (basename)
          // sits at offset (id.length - primary.length); secondary (dir)
          // starts at offset 0 of id.
          //
          // For skills and commands: the filter pre-splits positions per
          // axis, so primary uses matchPositions with offset 0, and
          // secondary uses secondaryMatchPositions with offset 0.
          const isPath =
            option.item.kind === 'folder' || option.item.kind === 'file';
          const primaryPositions = option.item.matchPositions;
          const primaryOffset = isPath
            ? option.item.id.length - option.item.primary.length
            : 0;
          const secondaryPositions = isPath
            ? option.item.matchPositions
            : option.item.kind === 'command'
              ? undefined
              : option.item.secondaryMatchPositions;
          const secondaryOffset = 0;
          const commandDescKey =
            option.item.kind === 'command' ? commandDescriptionKey(option.item.id) : null;
          const secondaryText = commandDescKey
            ? t(commandDescKey)
            : option.item.secondary;

          // Commands render as `/name` to mirror what the user typed and
          // make the slash-picker rows feel like first-class commands.
          const primaryText =
            (option.item.kind === 'command' || option.item.kind === 'prompt')
              ? `/${option.item.primary}`
              : option.item.primary;
          // Shift highlight positions by one to compensate for the leading
          // `/` we prepend for command rows.
          const primaryHighlightOffset =
            (option.item.kind === 'command' || option.item.kind === 'prompt') ? primaryOffset - 1 : primaryOffset;

          return (
            <div key={option.key}>
              {isSectionStart && (
                <div
                  // Inert section header — not selectable, not focusable.
                  className="px-2.5 pt-1.5 pb-0.5 text-xs uppercase tracking-wider text-muted-foreground/70 font-medium"
                  aria-hidden
                >
                  {t(section)}
                </div>
              )}
              <button
                type="button"
                ref={(el) => {
                  itemRefs.current[i] = el;
                  option.setRefElement(el);
                }}
                className={cn(
                  'flex w-full items-center text-left transition-colors',
                  drawer
                    ? 'gap-2 rounded-lg px-2.5 py-1.5 text-xs'
                    : 'gap-2.5 rounded-md px-2.5 py-2 text-sm',
                  i === selectedIndex
                    ? 'state-selected'
                    : 'hover:bg-hover',
                )}
                onMouseEnter={() => onHover(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelect(option);
                }}
              >
                {RowIcon && (
                  <RowIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                <span className={cn('shrink-0', drawer && 'font-medium')}>
                  <HighlightedText
                    text={primaryText}
                    positions={primaryPositions}
                    offset={primaryHighlightOffset}
                  />
                </span>
                {secondaryText && (
                  <span className={cn('truncate text-xs text-muted-foreground', !drawer && 'ml-2')}>
                    <HighlightedText
                      text={secondaryText}
                      positions={secondaryPositions}
                      offset={secondaryOffset}
                    />
                  </span>
                )}
                {option.item.scope && (
                  <span className="ml-auto shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs uppercase text-muted-foreground">
                    {option.item.scope === 'workspace'
                      ? t('scope_workspace')
                      : option.item.scope === 'global'
                        ? t('scope_global')
                        : option.item.scope === 'default'
                          ? t('scope_default')
                          : option.item.scope}
                  </span>
                )}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
