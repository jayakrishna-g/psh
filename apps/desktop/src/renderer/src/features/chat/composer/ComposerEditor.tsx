/**
 * Chat composer: assembles the shared Lexical editor (`@/ui/lexical`) with
 * chat-specific pieces —
 *   - the composer transformer set (emphasis, headings, lists, code blocks,
 *     inline code) driving markdown shortcuts and the submit round-trip,
 *   - inline `DecoratorNode` chips (`/skill`, `@path`, `@bot`) plus the
 *     LexicalTypeaheadMenuPlugin-backed trigger picker,
 *   - submit-on-Enter gated on the picker being closed,
 *   - ↑/↓ message-history navigation,
 *   - a suggested next message in the placeholder, which Tab fills in,
 *   - debounced native-JSON draft persistence wired to the chat-ui store's
 *     flush pipeline by the parent.
 *
 * All editor mechanics (content-editable chrome, undo history, markdown
 * shortcuts, initial-content restore, per-edit text mirror) live in the
 * shared `LexicalTextEditor`; behavior composes in as plugins from
 * `@/ui/lexical/plugins`.
 */

import { forwardRef, useCallback, useImperativeHandle, useRef } from 'react';
import {
  BOLD_STAR,
  BOLD_UNDERSCORE,
  CODE,
  HEADING,
  INLINE_CODE,
  ITALIC_STAR,
  ITALIC_UNDERSCORE,
  ORDERED_LIST,
  STRIKETHROUGH,
  UNORDERED_LIST,
  type Transformer,
} from '@lexical/markdown';
import { CodeNode } from '@lexical/code-core';
import { HeadingNode } from '@lexical/rich-text';
import { ListItemNode, ListNode } from '@lexical/list';
import { EditorRefPlugin } from '@lexical/react/LexicalEditorRefPlugin';
import { ListPlugin } from '@lexical/react/LexicalListPlugin';
import type { LexicalEditor } from 'lexical';

import type { ComposerPreferences, SkillInfo } from 'cairnly-runtime-bindings/types';
import { Kbd } from '@/ui/kbd';
import {
  LexicalTextEditor,
  type LexicalTextEditorHandle,
} from '@/ui/lexical/LexicalTextEditor';
import { AcceptSuggestionPlugin } from '@/ui/lexical/plugins/AcceptSuggestionPlugin';
import { AutoResizePlugin } from '@/ui/lexical/plugins/AutoResizePlugin';
import { DraftPersistencePlugin } from '@/ui/lexical/plugins/DraftPersistencePlugin';
import { HistoryNavigationPlugin } from '@/ui/lexical/plugins/HistoryNavigationPlugin';
import { SubmitOnEnterPlugin, type SubmitOptions } from '@/ui/lexical/plugins/SubmitOnEnterPlugin';

import { $insertPathChips, type SlashPrompt } from './triggers';
import { ComposerSkillNode } from './nodes/ComposerSkillNode';
import { ComposerPathNode } from './nodes/ComposerPathNode';
import { ComposerBotNode } from './nodes/ComposerBotNode';
import type { BotMention } from './triggers';
import { ComposerScratchPendingNode } from './nodes/ComposerScratchPendingNode';
import {
  ComposerScratchRefNode,
  type ComposerScratchReference,
} from './nodes/ComposerScratchRefNode';
import {
  ComposerPickerProvider,
  TriggerPickerPlugin,
  useIsComposerPickerOpen,
} from './plugins/TriggerPickerPlugin';
import { BUILT_IN_COMMANDS, type SlashCommand } from './commands';
import {
  ScratchRefBridgePlugin,
  type ScratchRefEditorBridge,
} from './plugins/ScratchRefBridgePlugin';
import type { ScratchReferencePresenceTransition } from '../scratchpad/reference-presence';
import { ComposerFormattingToolbarPlugin } from './plugins/ComposerFormattingToolbarPlugin';
import { PasteInterceptPlugin } from './plugins/PasteInterceptPlugin';

/**
 * Markdown shortcuts enabled in the composer. The same array drives both
 * the inline `MarkdownShortcutPlugin` (input transformation as the user
 * types) and the `$convertToMarkdownString` / `$convertFromMarkdownString`
 * round-trip (submit serialization + history recall). Symmetry guarantees
 * that anything the editor can interpret can also be re-emitted.
 *
 * Out of scope: block quotes, tables, links, images. Streamdown on the
 * user-bubble side still renders omitted constructs if the user pastes them
 * — they ride through as literal markdown text.
 */
const COMPOSER_TRANSFORMERS: Transformer[] = [
  CODE,
  HEADING,
  UNORDERED_LIST,
  ORDERED_LIST,
  BOLD_STAR,
  BOLD_UNDERSCORE,
  ITALIC_STAR,
  ITALIC_UNDERSCORE,
  STRIKETHROUGH,
  INLINE_CODE,
];

/**
 * Chip tokens serialize to their literal text via `getTextContent()`, which
 * the markdown serializer falls back to for un-transformed nodes — chips
 * emerge as plain `/skill` / `@path` / `@bot:<id>` strings in submitted messages.
 */
const COMPOSER_NODES = [
  ComposerSkillNode,
  ComposerPathNode,
  ComposerBotNode,
  ComposerScratchPendingNode,
  ComposerScratchRefNode,
  CodeNode,
  HeadingNode,
  ListNode,
  ListItemNode,
];

export type ComposerEditorHandle = Omit<
  LexicalTextEditorHandle,
  'clear' | 'clearIfUnchanged'
> & {
  clear: (options?: { preserveScratchRefs?: boolean }) => void;
  clearIfUnchanged: (
    fingerprint: string,
    options?: { preserveScratchRefs?: boolean },
  ) => boolean;
  insertScratchRef: (reference: ComposerScratchReference, leadingText?: string) => void;
  removeScratchRef: (
    reference: ComposerScratchReference,
    options?: { suppressTransition?: boolean },
  ) => void;
  replaceScratchRef: (
    current: ComposerScratchReference,
    replacement: ComposerScratchReference,
  ) => boolean;
  reserveScratchInsertion: (uploadId: string, displayName: string) => boolean;
  resolveScratchInsertion: (
    uploadId: string,
    reference: ComposerScratchReference,
    leadingText?: string,
  ) => boolean;
  discardScratchInsertion: (uploadId: string) => boolean;
  getScratchRefs: () => ComposerScratchReference[];
  /** Mention workspace files as `@path` chips at the caret, then focus the editor. */
  mentionPaths: (paths: readonly string[]) => void;
};

type ComposerEditorProps = {
  bots?: readonly BotMention[];
  onBotsOpen?: () => void;
  placeholder: string;
  /** A next message to offer: shown in place of the placeholder, Tab fills it in. */
  suggestion?: string | null;
  disabled?: boolean;
  skills: SkillInfo[];
  prompts?: SlashPrompt[];
  /** The @path picker loads this workspace's index on demand. */
  workspaceId: string | null;
  onSubmit: (text: string, options?: SubmitOptions) => boolean | void | Promise<boolean | void>;
  /** Called on every edit with the current literal text (chip tokens expanded). */
  onTextChange?: (text: string) => void;
  /** Called only when the editor crosses between empty and non-empty. */
  onContentPresenceChange?: (hasContent: boolean) => void;
  /**
   * Called with the serialized editor state (Lexical JSON; `''` when the
   * document is empty), debounced by the draft-persistence plugin and
   * flushed on unmount. Use for draft persistence; use `onTextChange` for
   * per-keystroke UI state.
   */
  onDraftChange?: (text: string) => void;
  /**
   * Hooks draft persistence into external lifecycle handling. App lifecycle
   * events flush pending state; chat/workspace deletion discards it. Must
   * return an unregister function.
   */
  registerDraftLifecycle?: (
    flush: () => void,
    discard: () => void,
  ) => () => void;
  /**
   * Paste rules that run ahead of the editor's own paste; return true to take
   * the paste. Anything that edits the document must wait until it returns.
   */
  onPaste?: (event: ClipboardEvent) => boolean;
  onScratchRefPresenceChange?: (transition: ScratchReferencePresenceTransition) => void;
  onScratchRefsChange?: (references: ComposerScratchReference[]) => void;
  /** Ordered oldest→newest. Empty array disables history nav. */
  historyMessages?: string[];
  /**
   * Serialized draft restored when this editor instance mounts: Lexical
   * editor-state JSON from `onDraftChange`, or legacy markdown/plain text.
   */
  initialText?: string;
  className?: string;
  maxHeight?: number;
  /** Use the denser inline editor chrome for compact surfaces. */
  compact?: boolean;
  /** Give an empty-state composer a larger multiline writing surface. */
  prominent?: boolean;
  /** Inline composer submits on Enter; expanded editors use Enter for paragraphs. */
  submitOnEnter?: boolean;
  /** Header host used by the expanded composer for its formatting controls. */
  toolbarContainer?: HTMLElement | null;
  /**
   * Mutate the chat's composer preferences (mode, llm, extras). Required
   * so built-in slash commands like `/plan` can switch the composer mode
   * via the same path the Mode-dropdown uses.
   */
  updatePreferences: (patch: Partial<ComposerPreferences>) => void;
  /**
   * Built-in slash commands surfaced in the `/` picker. Defaults to
   * `BUILT_IN_COMMANDS` — pass an empty array to disable commands in this
   * composer instance (e.g. for read-only previews).
   */
  commands?: readonly SlashCommand[];
};

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditor(props, ref) {
    // Picker-open state is scoped per composer so two composers rendered
    // side-by-side never share it. The provider is plain React context, so
    // it wraps outside the Lexical tree while the gate is read inside.
    return (
      <ComposerPickerProvider>
        <ComposerEditorBody ref={ref} {...props} />
      </ComposerPickerProvider>
    );
  },
);

const ComposerEditorBody = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditorBody(
    {
      placeholder,
      suggestion,
      disabled,
      skills,
      bots = [],
      onBotsOpen,
      prompts = [],
      workspaceId,
      onSubmit,
      onTextChange,
      onContentPresenceChange,
      onDraftChange,
      registerDraftLifecycle,
      onPaste,
      onScratchRefPresenceChange,
      onScratchRefsChange,
      historyMessages,
      initialText,
      className,
      maxHeight = 160,
      compact = false,
      prominent = false,
      submitOnEnter = true,
      toolbarContainer,
      updatePreferences,
      commands = BUILT_IN_COMMANDS,
    },
    ref,
  ) {
    // Ref-backed stable getter: submit/history handlers re-evaluate it at
    // keystroke time without re-registering when the picker opens/closes.
    const isPickerOpen = useIsComposerPickerOpen();

    const editorRef = useRef<LexicalTextEditorHandle>(null);
    const lexicalEditorRef = useRef<LexicalEditor | null>(null);
    const scratchBridgeRef = useRef<ScratchRefEditorBridge | null>(null);
    const registerScratchBridge = useCallback((bridge: ScratchRefEditorBridge | null) => {
      scratchBridgeRef.current = bridge;
    }, []);
    const preserveScratchRefsOnClear = useCallback(() => {
      const bridge = scratchBridgeRef.current;
      if (bridge && bridge.getReferences().length > 0) bridge.suppressNextRemoval();
    }, []);
    const shouldDeferHistory = useCallback(
      () => isPickerOpen() || (scratchBridgeRef.current?.getReferences().length ?? 0) > 0,
      [isPickerOpen],
    );

    useImperativeHandle(ref, () => ({
      focus: () => editorRef.current?.focus(),
      clear: (options) => {
        if (options?.preserveScratchRefs) preserveScratchRefsOnClear();
        editorRef.current?.clear();
      },
      replace: (text) => editorRef.current?.replace(text),
      getDocumentFingerprint: () => editorRef.current?.getDocumentFingerprint() ?? '',
      getSerializedDraft: () => editorRef.current?.getSerializedDraft() ?? '',
      clearIfUnchanged: (fingerprint, options) => {
        const editor = editorRef.current;
        if (!editor || editor.getDocumentFingerprint() !== fingerprint) return false;
        if (options?.preserveScratchRefs) preserveScratchRefsOnClear();
        return editor.clearIfUnchanged(fingerprint);
      },
      getText: () => editorRef.current?.getText() ?? '',
      insertScratchRef: (reference, leadingText) => {
        scratchBridgeRef.current?.insert(reference, leadingText);
      },
      removeScratchRef: (reference, options) => {
        scratchBridgeRef.current?.remove(reference, options?.suppressTransition);
      },
      replaceScratchRef: (current, replacement) => (
        scratchBridgeRef.current?.replace(current, replacement) ?? false
      ),
      reserveScratchInsertion: (uploadId, displayName) => (
        scratchBridgeRef.current?.reserveInsertion(uploadId, displayName) ?? false
      ),
      resolveScratchInsertion: (uploadId, reference, leadingText) => (
        scratchBridgeRef.current?.resolveInsertion(uploadId, reference, leadingText) ?? false
      ),
      discardScratchInsertion: (uploadId) => (
        scratchBridgeRef.current?.discardInsertion(uploadId) ?? false
      ),
      getScratchRefs: () => scratchBridgeRef.current?.getReferences() ?? [],
      mentionPaths: (paths) => {
        const editor = lexicalEditorRef.current;
        if (!editor) return;
        editor.update(() => {
          $insertPathChips(paths);
        }, { discrete: true });
        editor.focus();
      },
    }), [preserveScratchRefsOnClear]);

    return (
      <LexicalTextEditor
        ref={editorRef}
        namespace="cairnly-chat-composer"
        placeholder={suggestion || placeholder}
        placeholderHint={suggestion ? <Kbd className="shrink-0">Tab</Kbd> : undefined}
        disabled={disabled}
        nodes={COMPOSER_NODES}
        transformers={COMPOSER_TRANSFORMERS}
        initialText={initialText}
        onTextChange={onTextChange}
        onContentPresenceChange={onContentPresenceChange}
        className={className}
        maxHeight={maxHeight}
        compact={compact}
        prominent={prominent}
      >
        <EditorRefPlugin editorRef={lexicalEditorRef} />
        {submitOnEnter && (
          <SubmitOnEnterPlugin
            onSubmit={onSubmit}
            onAcceptedSubmit={preserveScratchRefsOnClear}
            transformers={COMPOSER_TRANSFORMERS}
            shouldDefer={isPickerOpen}
          />
        )}
        <HistoryNavigationPlugin
          history={historyMessages ?? []}
          transformers={COMPOSER_TRANSFORMERS}
          shouldDefer={shouldDeferHistory}
        />
        <AcceptSuggestionPlugin
          suggestion={suggestion}
          transformers={COMPOSER_TRANSFORMERS}
          shouldDefer={isPickerOpen}
        />
        <AutoResizePlugin maxHeight={maxHeight} />
        {onPaste && <PasteInterceptPlugin onPaste={onPaste} />}
        <ListPlugin />
        {toolbarContainer && (
          <ComposerFormattingToolbarPlugin container={toolbarContainer} />
        )}
        {onDraftChange && (
          <DraftPersistencePlugin
            onDraftChange={onDraftChange}
            registerLifecycle={registerDraftLifecycle}
          />
        )}
        <TriggerPickerPlugin
          bots={bots}
          onBotsOpen={onBotsOpen}
          commands={commands}
          skills={skills}
          prompts={prompts}
          workspaceId={workspaceId}
          updatePreferences={updatePreferences}
        />
        <ScratchRefBridgePlugin
          onReady={registerScratchBridge}
          onPresenceChange={onScratchRefPresenceChange}
          onReferencesChange={onScratchRefsChange}
        />
      </LexicalTextEditor>
    );
  },
);
