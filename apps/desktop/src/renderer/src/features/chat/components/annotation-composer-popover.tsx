import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ArrowUp, LoaderCircle, Pencil, X } from 'lucide-react';
import type { AnnotationTarget, MessageAnnotationTarget } from 'cairnly-runtime-bindings/scratchpad';
import {
  addAnnotationToComposer,
  editAnnotationInComposer,
} from '@/chat-dock/dock-actions';
import { Button } from '@/ui/button';
import { Field, FieldError, FieldGroup } from '@/ui/form-field';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/ui/input-group';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/ui/popover';
import { cn } from '@/lib/utils';
import type { ComposerScratchReference } from '../composer/nodes/ComposerScratchRefNode';
import { AnnotationIcon } from '../annotations/annotation-icon';
import {
  isAnnotationSelectionSurfaceEvent,
  registerAnnotationHighlightRanges,
  selectAnnotationAnchorRectIndex,
  unregisterAnnotationHighlightRanges,
  type AnnotationSelectionPoint,
} from '../annotations/annotation-utils';
import {
  applyAnnotationLifecycleEvent,
  retainAnnotationReference,
  subscribeAnnotationLifecycle,
  type RetainedAnnotationReference,
} from '../annotations/annotation-lifecycle';
import { scratchReferenceIdentity } from '../scratchpad/reference-presence';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { settle, type Settled } from '@/lib/settle';
import type { OverlayEvent } from '@/ui/overlay-events';

export type AnnotationDraft = {
  target: AnnotationTarget;
  quotedText: string;
};

export type AnnotationSubmission = {
  reference: ComposerScratchReference;
  comment: string;
};

export type RetainedAnnotation = RetainedAnnotationReference & {
  draft: AnnotationDraft;
};

/** The draft owner outlives its portal; hiding a pane is not cancelling a draft. */
function useAnnotationEditorState(initialComment = '') {
  const [comment, setComment] = useState(initialComment);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; };
  }, []);
  const reset = useCallback((value = '') => {
    generation.current += 1;
    inFlight.current = false;
    setComment(value);
    setSubmitting(false);
    setError(null);
  }, []);
  const submit = useCallback(async (
    operation: () => Promise<AnnotationSubmission>,
    onSubmitted: (submission: AnnotationSubmission) => void,
    fallbackError: string,
  ) => {
    if (inFlight.current || !mounted.current) return;
    inFlight.current = true;
    const owner = generation.current;
    const current = () => mounted.current && generation.current === owner;
    setSubmitting(true);
    setError(null);
    const settled = await settle(async () => {
      const result = await operation();
      if (current()) onSubmitted(result);
    });
    if (!settled.ok) {
      const cause = settled.error;
      if (current()) setError(cause instanceof Error ? cause.message : fallbackError);
    }
    if (current()) {
      inFlight.current = false;
      setSubmitting(false);
    }
  }, []);
  const isSubmitting = useCallback(() => inFlight.current, []);
  return { comment, setComment, submitting, error, reset, submit, isSubmitting };
}

/**
 * The composer an annotation is staged into takes focus as it inserts the
 * reference, before the submission resolves. That must not dismiss the
 * popover: dismissing resets the editor, which drops the submission's result
 * (the retained highlight). Electron 44 reports that focus move as focus
 * outside the popover; Electron 33 did not.
 */
function keepOpenWhileSubmitting(editor: Pick<ReturnType<typeof useAnnotationEditorState>, 'isSubmitting'>) {
  return (event: OverlayEvent) => {
    if (editor.isSubmitting()) event.preventDefault();
  };
}

/**
 * A hover preview closes when the pointer leaves, not when focus moves: the
 * chat composer's own selection updates fire focus events while the pointer
 * rests on a highlight (Electron 44), which would dismiss the preview as it
 * opens.
 */
function ignoreFocusOutside(event: OverlayEvent): void {
  event.preventDefault();
}

type AnnotationFormProps = {
  paneId?: string;
  draft: AnnotationDraft;
  reference?: ComposerScratchReference;
  initialComment?: string;
  editorState?: ReturnType<typeof useAnnotationEditorState>;
  onSubmitted: (submission: AnnotationSubmission) => void;
  onCancel?: () => void;
  variant?: 'popover' | 'inline';
};

function AnnotationForm({
  paneId,
  draft,
  reference,
  initialComment = '',
  editorState,
  onSubmitted,
  onCancel,
  variant = 'popover',
}: AnnotationFormProps) {
  const { t } = useTranslation('chat');
  const visible = useConversationVisible();
  const localEditor = useAnnotationEditorState(initialComment);
  const editor = editorState ?? localEditor;
  const { comment, setComment, submitting, error, submit: submitEditor } = editor;
  const errorId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const submitLabel = submitting
    ? t(reference ? 'annotation_saving' : 'annotation_adding')
    : t(reference ? 'annotation_save_action' : 'annotation_add_action');

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  const submit = useCallback(async () => {
    const normalized = comment.trim();
    if (!normalized || !visible) return;
    await submitEditor(async () => {
      const request = {
        comment: normalized,
        target: draft.target,
        quotedText: draft.quotedText,
      };
      const stagedReference = reference
        ? await editAnnotationInComposer(paneId, reference, request)
        : await addAnnotationToComposer(paneId, request);
      if (!stagedReference) throw new Error(t('annotation_composer_unavailable'));
      return {
        reference: stagedReference,
        comment: stagedReference.ref.annotation?.comment ?? normalized,
      };
    }, onSubmitted, t('annotation_submit_failed'));
  }, [comment, draft, submitEditor, onSubmitted, paneId, reference, t, visible]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }, [submit]);

  return (
    <form
      data-annotation-composer={variant}
      className={cn(variant === 'inline' && 'px-2 py-1.5')}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <FieldGroup>
        <Field data-disabled={submitting} data-invalid={Boolean(error)}>
          <InputGroup variant={variant === 'popover' ? 'plain' : 'default'}>
            <InputGroupTextarea
              ref={textareaRef}
              rows={1}
              maxHeight={96}
              value={comment}
              onChange={(event) => setComment(event.target.value.slice(0, 8_000))}
              onKeyDown={handleKeyDown}
              placeholder={t('annotation_comment_placeholder')}
              aria-label={t('annotation_comment_placeholder')}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? errorId : undefined}
              className="min-h-0 overflow-y-auto px-3 py-2"
              disabled={submitting}
            />
            <InputGroupAddon align="block-end" className="justify-end gap-1 px-2 pb-2">
              {comment.length >= 7_000 && (
                <span className="mr-auto text-xs">{comment.length}/8000</span>
              )}
              {onCancel && (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  title={t('cancel')}
                  aria-label={t('cancel')}
                  disabled={submitting}
                  onClick={onCancel}
                >
                  <X data-icon="inline-start" aria-hidden />
                  <span className="sr-only">{t('cancel')}</span>
                </Button>
              )}
              <Button
                type="submit"
                size="icon-xs"
                variant={comment.trim() ? 'default' : 'ghost'}
                title={submitLabel}
                aria-label={submitLabel}
                aria-keyshortcuts="Enter"
                aria-busy={submitting}
                disabled={!comment.trim() || submitting}
              >
                {submitting
                  ? <LoaderCircle data-icon="inline-start" aria-hidden className="motion-safe:animate-spin" />
                  : <ArrowUp data-icon="inline-start" aria-hidden />}
                <span className="sr-only">{submitLabel}</span>
              </Button>
            </InputGroupAddon>
          </InputGroup>
          {error && <FieldError id={errorId} role="alert" className={variant === 'popover' ? 'px-3 pb-2' : undefined}>{error}</FieldError>}
        </Field>
      </FieldGroup>
    </form>
  );
}

type AnnotationInlineComposerProps = {
  paneId?: string;
  draft: AnnotationDraft;
  onCancel: () => void;
  onSubmitted: (submission: AnnotationSubmission) => void;
};

/** Composer rendered inside a Monaco view zone or Pierre diff annotation slot. */
export function AnnotationInlineComposer({
  paneId,
  draft,
  onCancel,
  onSubmitted,
}: AnnotationInlineComposerProps) {
  return (
    <AnnotationForm
      paneId={paneId}
      draft={draft}
      variant="inline"
      onCancel={onCancel}
      onSubmitted={onSubmitted}
    />
  );
}

function AnnotationCommentPreview({
  paneId,
  annotation,
  editing,
  onEditingChange,
  onClose,
  editorState,
}: {
  paneId?: string;
  annotation: RetainedAnnotation;
  editing: boolean;
  onEditingChange: (editing: boolean) => void;
  onClose: () => void;
  editorState?: ReturnType<typeof useAnnotationEditorState>;
}) {
  const { t } = useTranslation('chat');
  if (editing) {
    return (
      <AnnotationForm
        editorState={editorState}
        paneId={paneId}
        draft={annotation.draft}
        reference={annotation.reference}
        initialComment={annotation.comment}
        onCancel={() => onEditingChange(false)}
        onSubmitted={() => {
          onEditingChange(false);
          onClose();
        }}
      />
    );
  }

  return (
    <div data-annotation-comment-preview className="flex flex-col gap-3">
      <p className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-popover-foreground">
        {annotation.comment}
      </p>
      <div className="flex justify-end">
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => onEditingChange(true)}
        >
          <Pencil data-icon="inline-start" aria-hidden />
          {t('annotation_edit_action')}
        </Button>
      </div>
    </div>
  );
}

/** Compact source-row marker whose hover preview contains the actual comment. */
export function AnnotationHighlightMarker({
  paneId,
  annotation,
}: {
  paneId?: string;
  annotation: RetainedAnnotation;
}) {
  const { t } = useTranslation('chat');
  const visible = useConversationVisible();
  const editor = useAnnotationEditorState();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  }, []);
  const scheduleClose = useCallback(() => {
    cancelClose();
    if (editing) return;
    closeTimerRef.current = setTimeout(() => setOpen(false), 120);
  }, [cancelClose, editing]);
  useEffect(() => cancelClose, [cancelClose]);
  useEffect(() => {
    if (!visible) {
      cancelClose();
      if (!editing) setOpen(false);
    }
  }, [cancelClose, editing, visible]);

  return (
    <Popover
      open={visible && open}
      onOpenChange={(nextOpen) => {
        if (!visible) return;
        if (nextOpen) setOpen(true);
        else if (!editing) setOpen(false);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="max-w-full rounded-full"
            data-annotation-highlight-marker
            aria-label={t('annotation_view_comment')}
            onMouseEnter={() => {
              cancelClose();
              setOpen(true);
            }}
            onMouseLeave={scheduleClose}
          />
        }
      >
        <AnnotationIcon data-icon="inline-start" aria-hidden />
        <span className="truncate">{t('annotation_added')}</span>
      </PopoverTrigger>
      <PopoverContent
        hidden={!visible}
        align="start"
        sideOffset={6}
        variant={editing ? 'input' : 'default'}
        className={cn('max-w-[calc(100vw-2rem)]', !editing && 'p-3')}
        onMouseEnter={cancelClose}
        onMouseLeave={scheduleClose}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onFocusOutside={ignoreFocusOutside}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <AnnotationCommentPreview
          editorState={editor}
          paneId={paneId}
          annotation={annotation}
          editing={editing}
          onEditingChange={(next) => {
            cancelClose();
            editor.reset(next ? annotation.comment : '');
            setEditing(next);
          }}
          onClose={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

/** A point the comment popover hangs from, tracked by the caller (e.g. an element inside a frame). */
export type AnnotationVirtualAnchor = {
  getBoundingClientRect: () => DOMRect;
  contextElement?: Element;
};

/** The comment form in a popover at `anchor`, for targets that are not DOM text (artifact elements). */
export function AnnotationAnchoredComposer({
  paneId,
  draft,
  anchor,
  onClose,
}: {
  paneId?: string;
  draft: AnnotationDraft;
  anchor: AnnotationVirtualAnchor;
  onClose: () => void;
}) {
  // Radix reads the anchor from `current` after each render.
  const anchorRef = useMemo(() => ({ current: anchor }), [anchor]);
  const editor = useAnnotationEditorState();
  return (
    <Popover open onOpenChange={(open) => { if (!open) onClose(); }}>
      <PopoverAnchor virtualRef={anchorRef} />
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={8}
        collisionPadding={12}
        variant="input"
        className="max-w-[calc(100vw-2rem)]"
        onFocusOutside={keepOpenWhileSubmitting(editor)}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <AnnotationForm
          editorState={editor}
          paneId={paneId}
          draft={draft}
          onCancel={onClose}
          onSubmitted={onClose}
        />
      </PopoverContent>
    </Popover>
  );
}

type AnnotationActionProps = {
  paneId?: string;
  /** The trigger: one element, which the popover renders as its anchor. */
  children: ReactElement;
} & (
  | {
      target: AnnotationTarget;
      quotedText: string;
      prepareDraft?: never;
    }
  | {
      target?: never;
      quotedText?: never;
      prepareDraft: () => AnnotationDraft | Promise<AnnotationDraft>;
    }
);

/** Trigger a whole-target annotation from an existing action button. */
export function AnnotationAction({
  paneId,
  target,
  quotedText,
  prepareDraft,
  children,
}: AnnotationActionProps) {
  const { t } = useTranslation('chat');
  const visible = useConversationVisible();
  const editor = useAnnotationEditorState();
  const resetEditor = editor.reset;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<AnnotationDraft | null>(null);
  const preparationRef = useRef(0);
  useLayoutEffect(() => () => { preparationRef.current += 1; }, [visible]);

  const handleOpenChange = useCallback(async (nextOpen: boolean) => {
    const preparation = ++preparationRef.current;
    if (!nextOpen) {
      setOpen(false);
      setDraft(null);
      resetEditor();
      return;
    }
    const prepared: Settled<AnnotationDraft> = prepareDraft
      ? await settle(prepareDraft)
      : { ok: true, value: { target: target!, quotedText: quotedText! } };
    if (preparation !== preparationRef.current) return;
    if (!prepared.ok) {
      const { error } = prepared;
      toast.error(error instanceof Error ? error.message : t('annotation_submit_failed'));
      return;
    }
    setDraft(prepared.value);
    setOpen(true);
  }, [resetEditor, prepareDraft, quotedText, t, target]);

  return (
    <Popover open={visible && open} onOpenChange={(nextOpen) => { if (visible) void handleOpenChange(nextOpen); }}>
      <PopoverTrigger render={children} />
      {draft && (
        <PopoverContent hidden={!visible} align="start" variant="input" className="max-w-[calc(100vw-2rem)]"
          onFocusOutside={keepOpenWhileSubmitting(editor)}
          onCloseAutoFocus={(event) => { if (!visible) event.preventDefault(); }}>
          <AnnotationForm
            editorState={editor}
            paneId={paneId}
            draft={draft}
            onCancel={() => void handleOpenChange(false)}
            onSubmitted={() => void handleOpenChange(false)}
          />
        </PopoverContent>
      )}
    </Popover>
  );
}

type SelectionState = {
  text: string;
  start: number;
  end: number;
};

type SelectionVirtualAnchor = {
  getBoundingClientRect: () => DOMRect;
  contextElement: Element;
};

function rangeClientRects(range: Range): DOMRect[] {
  return Array.from(range.getClientRects()).filter((rect) => rect.width > 0 || rect.height > 0);
}

type RetainedTextAnnotation = RetainedAnnotation & {
  range: Range;
};

type MessageAnnotationSelectionProps = {
  paneId?: string;
  target: Omit<MessageAnnotationTarget, 'selectionStart' | 'selectionEnd'>;
  children: ReactNode;
  className?: string;
  /**
   * No comment action, e.g. while the text is still streaming. The wrapper
   * stays mounted so the text under it is not rebuilt when it turns on.
   */
  disabled?: boolean;
};

type AnnotationTextSelectionProps = {
  paneId?: string;
  prepareDraft: (selection: SelectionState) => AnnotationDraft | Promise<AnnotationDraft>;
  children: ReactNode;
  className?: string;
  /** Selections start no comment while set. */
  disabled?: boolean;
};

/** Contextual comment action for an explicitly bounded rendered-text surface. */
export function AnnotationTextSelection({
  paneId,
  prepareDraft,
  children,
  className,
  disabled = false,
}: AnnotationTextSelectionProps) {
  const { t } = useTranslation('chat');
  const visible = useConversationVisible();
  const editor = useAnnotationEditorState();
  const hoverEditor = useAnnotationEditorState();
  const resetEditor = editor.reset;
  const resetHoverEditor = hoverEditor.reset;
  const rootRef = useRef<HTMLDivElement>(null);
  const virtualAnchorRef = useRef<SelectionVirtualAnchor | null>(null);
  const hoverAnchorRef = useRef<SelectionVirtualAnchor | null>(null);
  const selectedRangeRef = useRef<Range | null>(null);
  const highlightOwnerRef = useRef<object>({});
  const preparationRef = useRef(0);
  useLayoutEffect(() => () => { preparationRef.current += 1; }, [visible]);
  const hoverCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [annotations, setAnnotations] = useState<RetainedTextAnnotation[]>([]);
  const [draft, setDraft] = useState<AnnotationDraft | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [hoveredAnnotationIdentity, setHoveredAnnotationIdentity] = useState<string | null>(null);
  const [hoverEditing, setHoverEditing] = useState(false);
  const visibleAnnotations = useMemo(
    () => annotations.filter((annotation) => annotation.present),
    [annotations],
  );
  const hoveredAnnotation = useMemo(
    () => visibleAnnotations.find(
      (annotation) => scratchReferenceIdentity(annotation.reference) === hoveredAnnotationIdentity,
    ) ?? null,
    [hoveredAnnotationIdentity, visibleAnnotations],
  );

  const cancelHoverClose = useCallback(() => {
    if (hoverCloseTimerRef.current) clearTimeout(hoverCloseTimerRef.current);
    hoverCloseTimerRef.current = null;
  }, []);
  const closeHoveredAnnotation = useCallback(() => {
    cancelHoverClose();
    hoverAnchorRef.current = null;
    setHoveredAnnotationIdentity(null);
    setHoverEditing(false);
    resetHoverEditor();
  }, [cancelHoverClose, resetHoverEditor]);
  const scheduleHoverClose = useCallback(() => {
    cancelHoverClose();
    if (hoverEditing) return;
    hoverCloseTimerRef.current = setTimeout(closeHoveredAnnotation, 120);
  }, [cancelHoverClose, closeHoveredAnnotation, hoverEditing]);

  useEffect(() => cancelHoverClose, [cancelHoverClose]);
  useEffect(() => subscribeAnnotationLifecycle((event) => {
    setAnnotations((current) => applyAnnotationLifecycleEvent(current, event));
  }), []);

  const captureSelection = useCallback((point?: AnnotationSelectionPoint) => {
    if (!visible || disabled) return;
    resetEditor();
    const root = rootRef.current;
    const browserSelection = window.getSelection();
    if (!root || !browserSelection || browserSelection.rangeCount !== 1 || browserSelection.isCollapsed) {
      preparationRef.current += 1;
      virtualAnchorRef.current = null;
      selectedRangeRef.current = null;
      setSelection(null);
      setDraft(null);
      setEditorOpen(false);
      setPreparing(false);
      return;
    }
    const range = browserSelection.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
      preparationRef.current += 1;
      virtualAnchorRef.current = null;
      selectedRangeRef.current = null;
      setSelection(null);
      setDraft(null);
      setEditorOpen(false);
      setPreparing(false);
      return;
    }
    const text = range.toString();
    if (!text.trim()) {
      preparationRef.current += 1;
      virtualAnchorRef.current = null;
      selectedRangeRef.current = null;
      setSelection(null);
      setDraft(null);
      setEditorOpen(false);
      setPreparing(false);
      return;
    }
    if (text.length > 262_144) {
      preparationRef.current += 1;
      virtualAnchorRef.current = null;
      selectedRangeRef.current = null;
      setSelection(null);
      setDraft(null);
      setEditorOpen(false);
      setPreparing(false);
      toast.error(t('annotation_target_too_large'));
      return;
    }
    const prefixRange = range.cloneRange();
    prefixRange.selectNodeContents(root);
    prefixRange.setEnd(range.startContainer, range.startOffset);
    const start = prefixRange.toString().length;
    const stableRange = range.cloneRange();
    selectedRangeRef.current = stableRange;
    const anchorRectIndex = selectAnnotationAnchorRectIndex(rangeClientRects(stableRange), point);
    virtualAnchorRef.current = {
      contextElement: root,
      getBoundingClientRect: () => {
        const rects = rangeClientRects(stableRange);
        return rects[anchorRectIndex] ?? stableRange.getBoundingClientRect();
      },
    };
    preparationRef.current += 1;
    closeHoveredAnnotation();
    setDraft(null);
    setEditorOpen(false);
    setPreparing(false);
    setSelection({
      text,
      start,
      end: start + text.length,
    });
  }, [closeHoveredAnnotation, disabled, resetEditor, t, visible]);

  const close = useCallback(() => {
    preparationRef.current += 1;
    virtualAnchorRef.current = null;
    selectedRangeRef.current = null;
    setSelection(null);
    setDraft(null);
    setEditorOpen(false);
    setPreparing(false);
    resetEditor();
    const browserSelection = window.getSelection();
    // A hidden owner must not clear a new selection made in another pane.
    if (rootRef.current?.contains(browserSelection?.anchorNode ?? null)) browserSelection?.removeAllRanges();
  }, [resetEditor]);

  useEffect(() => {
    if (!visible) {
      cancelHoverClose();
      if (!editorOpen) close();
      if (!hoverEditing) closeHoveredAnnotation();
    }
  }, [cancelHoverClose, close, closeHoveredAnnotation, editorOpen, hoverEditing, visible]);

  const retainSelectionHighlight = useCallback((submission: AnnotationSubmission) => {
    const range = selectedRangeRef.current;
    if (range && draft) {
      setAnnotations((current) => retainAnnotationReference(current, {
        reference: submission.reference,
        comment: submission.comment,
        draft,
        present: true,
        range: range.cloneRange(),
      }));
    }
    close();
  }, [close, draft]);

  useEffect(() => {
    const owner = highlightOwnerRef.current;
    registerAnnotationHighlightRanges(
      owner,
      visibleAnnotations.map((annotation) => annotation.range),
    );
    return () => unregisterAnnotationHighlightRanges(owner);
  }, [visibleAnnotations]);

  const handleAnnotationHover = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (selection || hoverEditing) return;
    const root = rootRef.current;
    if (!root) return;
    const hovered = [...visibleAnnotations].reverse().find((annotation) => (
      rangeClientRects(annotation.range).some((rect) => (
        event.clientX >= rect.left
        && event.clientX <= rect.right
        && event.clientY >= rect.top
        && event.clientY <= rect.bottom
      ))
    ));
    if (!hovered) {
      scheduleHoverClose();
      return;
    }
    cancelHoverClose();
    const anchorRectIndex = selectAnnotationAnchorRectIndex(
      rangeClientRects(hovered.range),
      { x: event.clientX, y: event.clientY },
    );
    hoverAnchorRef.current = {
      contextElement: root,
      getBoundingClientRect: () => {
        const rects = rangeClientRects(hovered.range);
        return rects[anchorRectIndex] ?? hovered.range.getBoundingClientRect();
      },
    };
    setHoveredAnnotationIdentity(scratchReferenceIdentity(hovered.reference));
  }, [cancelHoverClose, hoverEditing, scheduleHoverClose, selection, visibleAnnotations]);

  const openEditor = useCallback(async () => {
    if (!selection || preparing) return;
    const preparation = ++preparationRef.current;
    setPreparing(true);
    const prepared = await settle(() => prepareDraft(selection));
    if (preparation !== preparationRef.current) return;
    setPreparing(false);
    if (!prepared.ok) {
      const { error } = prepared;
      toast.error(error instanceof Error ? error.message : t('annotation_submit_failed'));
      return;
    }
    setDraft(prepared.value);
    setEditorOpen(true);
  }, [prepareDraft, preparing, selection, t]);

  return (
    <div
      ref={rootRef}
      className={cn('relative', className)}
      data-annotation-highlight-count={visibleAnnotations.length || undefined}
      onMouseMove={handleAnnotationHover}
      onMouseLeave={scheduleHoverClose}
      onMouseUp={(event: ReactMouseEvent<HTMLDivElement>) => {
        if (!isAnnotationSelectionSurfaceEvent(event.currentTarget, event.target)) return;
        captureSelection({ x: event.clientX, y: event.clientY });
      }}
      onKeyUp={(event) => {
        if (!isAnnotationSelectionSurfaceEvent(event.currentTarget, event.target)) return;
        captureSelection();
      }}
    >
      {children}
      <Popover open={visible && selection != null} onOpenChange={(open) => { if (visible && !open) close(); }}>
        {selection && (
          <>
            <PopoverAnchor virtualRef={virtualAnchorRef as RefObject<SelectionVirtualAnchor>} />
            <PopoverContent
              hidden={!visible}
              side="top"
              align="center"
              sideOffset={8}
              collisionPadding={12}
              variant={editorOpen ? 'input' : 'default'}
              className={cn('max-w-[calc(100vw-2rem)]', !editorOpen && 'w-auto p-0.5')}
              onOpenAutoFocus={(event) => {
                if (!editorOpen) event.preventDefault();
              }}
              onFocusOutside={keepOpenWhileSubmitting(editor)}
              onCloseAutoFocus={(event) => event.preventDefault()}
            >
              {editorOpen && draft ? (
                <AnnotationForm
                  editorState={editor}
                  paneId={paneId}
                  draft={draft}
                  onCancel={close}
                  onSubmitted={retainSelectionHighlight}
                />
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-selection-annotation-action
                  disabled={preparing}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => void openEditor()}
                >
                  <AnnotationIcon data-icon="inline-start" aria-hidden />
                  {t('annotation_comment_action')}
                </Button>
              )}
            </PopoverContent>
          </>
        )}
      </Popover>
      <Popover
        open={visible && hoveredAnnotation != null}
        onOpenChange={(open) => {
          if (visible && !open && !hoverEditing) closeHoveredAnnotation();
        }}
      >
        {hoveredAnnotation && (
          <>
            <PopoverAnchor virtualRef={hoverAnchorRef as RefObject<SelectionVirtualAnchor>} />
            <PopoverContent
              hidden={!visible}
              side="top"
              align="center"
              sideOffset={8}
              collisionPadding={12}
              variant={hoverEditing ? 'input' : 'default'}
              className={cn('max-w-[calc(100vw-2rem)]', !hoverEditing && 'p-3')}
              onMouseEnter={cancelHoverClose}
              onMouseLeave={scheduleHoverClose}
              onOpenAutoFocus={(event) => event.preventDefault()}
              onFocusOutside={ignoreFocusOutside}
              onCloseAutoFocus={(event) => event.preventDefault()}
            >
              <AnnotationCommentPreview
                editorState={hoverEditor}
                paneId={paneId}
                annotation={hoveredAnnotation}
                editing={hoverEditing}
                onEditingChange={(next) => {
                  cancelHoverClose();
                  hoverEditor.reset(next ? hoveredAnnotation.comment : '');
                  setHoverEditing(next);
                }}
                onClose={closeHoveredAnnotation}
              />
            </PopoverContent>
          </>
        )}
      </Popover>
    </div>
  );
}

/** Add rendered-message selection offsets to the generic text-selection UI. */
export function MessageAnnotationSelection({
  paneId,
  target,
  children,
  className,
  disabled,
}: MessageAnnotationSelectionProps) {
  const prepareDraft = useCallback((selection: SelectionState): AnnotationDraft => ({
    quotedText: selection.text,
    target: {
      ...target,
      selectionStart: selection.start,
      selectionEnd: selection.end,
    },
  }), [target]);

  return (
    <AnnotationTextSelection
      paneId={paneId}
      prepareDraft={prepareDraft}
      className={className}
      disabled={disabled}
    >
      {children}
    </AnnotationTextSelection>
  );
}
