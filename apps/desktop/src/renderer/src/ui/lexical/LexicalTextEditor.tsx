/**
 * Shared Lexical-backed rich-text input. Owns the editor shell that every
 * consumer needs — LexicalComposer setup, the content-editable surface with
 * placeholder, undo/redo history, markdown input shortcuts, initial-content
 * restore, and a cheap per-edit `onTextChange` — and nothing app-specific.
 *
 * Behavior (submit-on-Enter, draft persistence, auto-resize, history
 * recall, typeahead pickers, …) composes in as plugins passed via
 * `children`; see `./plugins/`. Feature wrappers such as the chat
 * `ComposerEditor` assemble the core with their transformer set, custom
 * nodes, and plugin selection.
 */

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from 'react';
import type { ReactNode, Ref } from 'react';
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { RichTextPlugin } from '@lexical/react/LexicalRichTextPlugin';
import { MarkdownShortcutPlugin } from '@lexical/react/LexicalMarkdownShortcutPlugin';
import { ContentEditable } from '@lexical/react/LexicalContentEditable';
import { HistoryPlugin } from '@lexical/react/LexicalHistoryPlugin';
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { LexicalErrorBoundary } from '@lexical/react/LexicalErrorBoundary';
import type { Transformer } from '@lexical/markdown';
import { $getRoot, type EditorState, type Klass, type LexicalNode } from 'lexical';

import { cn } from '@/lib/utils';
import {
  $hasNonWhitespaceContent,
  $replaceRootText,
  decodeSerializedEditorStateDraft,
  isSerializedEditorState,
  readEditorMarkdown,
  readSerializedEditorDraft,
} from './editor-state';

export type LexicalTextEditorHandle = {
  focus: () => void;
  clear: () => void;
  /**
   * Replace the document with `text` (markdown), as typing over it would:
   * one undoable edit, caret at the end, published like any other edit.
   */
  replace: (text: string) => void;
  /** Stable serialization used to protect async submit acknowledgement. */
  getDocumentFingerprint: () => string;
  /** Clear only when the document is still exactly the admitted revision. */
  clearIfUnchanged: (fingerprint: string) => boolean;
  /** Serialize the current document to markdown with the editor's transformer set. */
  getText: () => string;
  /** Lossless native draft snapshot for moving the editor between UI surfaces. */
  getSerializedDraft: () => string;
};

export type LexicalTextEditorProps = {
  namespace: string;
  placeholder?: string;
  /**
   * Shown after the placeholder, such as the key that accepts a suggested
   * message; the placeholder then keeps to one line.
   */
  placeholderHint?: ReactNode;
  disabled?: boolean;
  /** Custom node classes registered with the editor. */
  nodes?: ReadonlyArray<Klass<LexicalNode>>;
  /**
   * Markdown transformer set: drives inline input shortcuts and the
   * markdown round-trip (`getText`, initial-content parse). Pass the same
   * array to plugins that serialize (submit, history recall) so anything
   * the editor can interpret can also be re-emitted.
   */
  transformers?: Transformer[];
  /**
   * Content restored when this editor instance mounts: explicitly marked
   * Lexical editor-state JSON (e.g. from `DraftPersistencePlugin`), or
   * markdown/plain text.
   */
  initialText?: string;
  /** Called on every edit with the current literal text (cheap; no serialization). */
  onTextChange?: (text: string) => void;
  /** Called only when content crosses between empty and non-empty. */
  onContentPresenceChange?: (hasContent: boolean) => void;
  className?: string;
  maxHeight?: number;
  /** Reduce one-line editor height without changing expanded editing surfaces. */
  compact?: boolean;
  /** Increase the inline editor height for prominent empty-state composition. */
  prominent?: boolean;
  /** Lexical plugins rendered inside the composer context. */
  children?: ReactNode;
};

export const LexicalTextEditor = forwardRef<LexicalTextEditorHandle, LexicalTextEditorProps>(
  function LexicalTextEditor(
    {
      namespace,
      placeholder,
      placeholderHint,
      disabled,
      nodes = [],
      transformers = [],
      initialText,
      onTextChange,
      onContentPresenceChange,
      className,
      maxHeight = 160,
      compact = false,
      prominent = false,
      children,
    },
    ref,
  ) {
    const initialConfig = {
      namespace,
      onError: (error: Error) => {
        console.error(`[${namespace}] lexical error`, error);
      },
      nodes: [...nodes],
      editable: !disabled,
      // Serialized-JSON content is restored by EditorChrome after init (see
      // its layout effect); only markdown/plain content parses here.
      editorState: () =>
        $replaceRootText(
          initialText && !isSerializedEditorState(initialText) ? initialText : '',
          transformers,
        ),
    };

    return (
      <LexicalComposer initialConfig={initialConfig}>
        <EditorChrome
          ref={ref}
          placeholder={placeholder}
          placeholderHint={placeholderHint}
          disabled={disabled}
          transformers={transformers}
          initialText={initialText}
          onTextChange={onTextChange}
          onContentPresenceChange={onContentPresenceChange}
          className={className}
          maxHeight={maxHeight}
          compact={compact}
          prominent={prominent}
        >
          {children}
        </EditorChrome>
      </LexicalComposer>
    );
  },
);

type EditorChromeProps = Pick<
  LexicalTextEditorProps,
  | 'placeholder'
  | 'placeholderHint'
  | 'disabled'
  | 'initialText'
  | 'onTextChange'
  | 'onContentPresenceChange'
  | 'className'
  | 'maxHeight'
  | 'compact'
  | 'prominent'
  | 'children'
> & {
  transformers: Transformer[];
};

const EditorChrome = forwardRef<LexicalTextEditorHandle, EditorChromeProps>(function EditorChrome(
  {
    placeholder,
    placeholderHint,
    disabled,
    transformers,
    initialText,
    onTextChange,
    onContentPresenceChange,
    className,
    maxHeight = 160,
    compact = false,
    prominent = false,
    children,
  },
  ref,
) {
  const [editor] = useLexicalComposerContext();
  const contentEditableRef = useRef<HTMLDivElement | null>(null);
  const lastHasContentRef = useRef<boolean | null>(null);

  const publishContentState = useCallback((state: EditorState) => {
    state.read(() => {
      if (onTextChange) {
        onTextChange($getRoot().getTextContent());
      }
      if (onContentPresenceChange) {
        const hasContent = $hasNonWhitespaceContent();
        if (lastHasContentRef.current !== hasContent) {
          lastHasContentRef.current = hasContent;
          onContentPresenceChange(hasContent);
        }
      }
    });
  }, [onContentPresenceChange, onTextChange]);
  const publishContentStateRef = useRef(publishContentState);
  useLayoutEffect(() => {
    publishContentStateRef.current = publishContentState;
  });

  useImperativeHandle(ref, () => ({
    focus: () => {
      editor.focus();
    },
    clear: () => {
      editor.update(() => {
        $replaceRootText('', transformers);
      });
    },
    replace: (text) => {
      editor.update(() => {
        $replaceRootText(text, transformers);
      }, { discrete: true });
    },
    getDocumentFingerprint: () => JSON.stringify(editor.getEditorState().toJSON()),
    clearIfUnchanged: (fingerprint) => {
      if (JSON.stringify(editor.getEditorState().toJSON()) !== fingerprint) return false;
      editor.update(() => {
        $replaceRootText('', transformers);
      });
      return true;
    },
    getText: () => readEditorMarkdown(editor, transformers),
    getSerializedDraft: () => readSerializedEditorDraft(editor),
  }), [editor, transformers]);

  useEffect(() => {
    editor.setEditable(!disabled);
  }, [editor, disabled]);

  // Restore explicitly marked serialized-JSON content after init instead of via
  // initialConfig so a parse failure (e.g. node schema drift across app
  // versions) degrades to an empty editor rather than crashing it.
  // Mount-only: later `initialText` updates are echoes of the consumer's
  // own persistence and must not clobber what the user is typing.
  // 'history-merge' keeps the restore out of the undo stack, matching
  // initial-state semantics.
  const initialTextRef = useRef(initialText);
  useLayoutEffect(() => {
    const text = initialTextRef.current;
    const serializedState = text ? decodeSerializedEditorStateDraft(text) : null;
    if (serializedState) {
      try {
        editor.setEditorState(editor.parseEditorState(serializedState), { tag: 'history-merge' });
      } catch (error) {
        console.warn('[lexical] could not restore serialized editor state', error);
      }
    }
    // OnChangePlugin intentionally ignores initial/history-merge state, so
    // publish one initial presence value after restoration.
    publishContentStateRef.current(editor.getEditorState());
  }, [editor]);

  return (
    <div className="relative">
      <RichTextPlugin
        contentEditable={
          <ContentEditable
            ref={contentEditableRef as unknown as Ref<HTMLDivElement>}
            className={cn(
              'cairnly-composer-rich resize-none rounded-none border-0 bg-transparent',
                  'leading-normal shadow-none outline-hidden',
              'whitespace-pre-wrap wrap-break-word',
              'focus-visible:ring-0',
              prominent
                    ? 'min-h-16 px-5 py-2 text-sm font-normal'
                    : compact
                      ? 'min-h-9 px-3 py-2 text-sm font-normal'
                      : 'min-h-10 px-3 py-2.5 text-sm font-normal',
              className,
            )}
            style={{ maxHeight, overflowY: 'auto' }}
            aria-placeholder={placeholder ?? ''}
            placeholder={
              <div className={cn(
                    'pointer-events-none absolute',
                    prominent
                      ? 'left-5 top-2 text-sm text-placeholder'
                      : compact
                        ? 'left-3 top-2 text-sm text-placeholder'
                        : 'left-3 top-2.5 text-sm text-placeholder',
                    placeholderHint && cn('flex items-center gap-2', prominent ? 'right-5' : 'right-3'),
              )}>
                {placeholderHint ? (
                  <>
                    <span className="min-w-0 truncate">{placeholder}</span>
                    {placeholderHint}
                  </>
                ) : placeholder}
              </div>
            }
          />
        }
        ErrorBoundary={LexicalErrorBoundary}
      />
      {transformers.length > 0 && <MarkdownShortcutPlugin transformers={transformers} />}
      <HistoryPlugin />
      {(onTextChange || onContentPresenceChange) && (
        <OnChangePlugin
          onChange={publishContentState}
          ignoreSelectionChange
        />
      )}
      {children}
    </div>
  );
});
