import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { editor } from 'monaco-editor';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import type { EditorDocument } from '../lib/editor-document';
import {
  clearActiveCodeEditor,
  setActiveCodeEditor,
} from '../lib/editor-actions';
import {
  CodeFileAnnotations,
  type CodeFileAnnotationProps,
} from './CodeFileAnnotations';
export type {
  CodeFileInlineAnnotation,
  CodeFileLineSelection,
} from './CodeFileAnnotations';

type CodeFileViewerProps = {
  path: string;
  /** Immutable attachments can share a name while owning different content. */
  cacheKey?: string;
  workspaceId?: string;
  document?: EditorDocument;
  location?: { line?: number; column?: number; requestId: string };
  initialContent: string;
  className?: string;
  wrap?: boolean;
  onChange?: (content: string) => void;
  onSave?: () => void;
} & CodeFileAnnotationProps;

/** An editor view owns focus/selection/layout; the workspace document owns text,
 * undo and save state. No filesystem paths or Runtime credentials enter Monaco. */
export const CodeFileViewer = memo(function CodeFileViewer(
  props: CodeFileViewerProps,
) {
  const { t } = useTranslation('chat');
  const {
    path,
    cacheKey,
    workspaceId,
    document: workingDocument,
    className,
    wrap = true,
  } = props;
  const host = useRef<HTMLDivElement>(null);
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<typeof import('monaco-editor') | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const viewState = useRef<editor.ICodeEditorViewState | null>(null);
  const [status, setStatus] = useState({
    line: 1,
    column: 1,
    language: '',
    eol: 'LF',
  });
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    setReady(false);
    setError(null);
    void import('../lib/monaco-loader')
      .then(({ monaco, languageForPath }) => {
        if (cancelled || !host.current) return;
        const model =
          workingDocument?.model ??
          monaco.editor.createModel(
            workingDocument?.getContent() ?? propsRef.current.initialContent,
            languageForPath(path),
            workingDocument ? monaco.Uri.parse(workingDocument.uri) : undefined,
          );
        workingDocument?.attachModel(model);
        const codeEditor = monaco.editor.create(host.current, {
          model,
          automaticLayout: true,
          readOnly: !workingDocument && !propsRef.current.onChange,
          domReadOnly: !workingDocument && !propsRef.current.onChange,
          wordWrap: propsRef.current.wrap === false ? 'off' : 'on',
          fontFamily:
            getComputedStyle(host.current)
              .getPropertyValue('--font-mono')
              .trim() || 'monospace',
          fontSize: 13,
          lineHeight: 21,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          padding: { top: 12, bottom: 12 },
          renderLineHighlight: 'all',
          smoothScrolling: true,
          bracketPairColorization: { enabled: true },
          guides: { bracketPairs: true },
          folding: true,
          showFoldingControls: 'mouseover',
          stickyScroll: { enabled: true },
          ariaLabel: t('editor_aria', { path }),
        });
        editorRef.current = codeEditor;
        monacoRef.current = monaco;
        if (viewState.current) codeEditor.restoreViewState(viewState.current);
        // The editor theme follows the app's mode globally (monaco-theme.ts).
        const activate = () =>
          setActiveCodeEditor({
            editor: codeEditor,
            path,
            workspaceId,
            save: workingDocument
              ? () => {
                  void workingDocument.coordinator.flush();
                }
              : propsRef.current.onSave,
          });
        const subscriptions = [
          codeEditor.onDidFocusEditorWidget(activate),
          codeEditor.onDidChangeCursorPosition(({ position }) => {
            setStatus({
              line: position.lineNumber,
              column: position.column,
              language: model.getLanguageId(),
              eol: model.getEOL() === '\r\n' ? 'CRLF' : 'LF',
            });
          }),
        ];
        if (!workingDocument)
          subscriptions.push(
            model.onDidChangeContent(() =>
              propsRef.current.onChange?.(model.getValue(undefined, true)),
            ),
          );
        codeEditor.addCommand(
          monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
          () => {
            if (workingDocument) void workingDocument.coordinator.flush();
            else propsRef.current.onSave?.();
          },
        );
        setStatus({
          line: 1,
          column: 1,
          language: model.getLanguageId(),
          eol: model.getEOL() === '\r\n' ? 'CRLF' : 'LF',
        });
        setReady(true);
        dispose = () => {
          viewState.current = codeEditor.saveViewState();
          subscriptions.forEach((subscription) => subscription.dispose());
          clearActiveCodeEditor(codeEditor);
          codeEditor.dispose();
          if (!workingDocument) model.dispose();
          editorRef.current = null;
        };
      })
      .catch((cause: unknown) => {
        if (!cancelled)
          setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [path, cacheKey, workspaceId, workingDocument, attempt, t]);

  useEffect(() => {
    editorRef.current?.updateOptions({ wordWrap: wrap ? 'on' : 'off' });
  }, [wrap, ready]);
  useEffect(() => {
    const codeEditor = editorRef.current;
    if (!props.location || !codeEditor) return;
    const position = props.location.line
      ? codeEditor
          .getModel()
          ?.validatePosition({
            lineNumber: props.location.line,
            column: props.location.column ?? 1,
          })
      : null;
    if (position) {
      codeEditor.setPosition(position);
      codeEditor.revealPositionInCenter(position);
    }
    codeEditor.focus();
  }, [props.location, ready]);
  useEffect(() => {
    if (!workingDocument && !props.onChange)
      editorRef.current?.getModel()?.setValue(props.initialContent);
  }, [workingDocument, props.onChange, props.initialContent, ready]);

  return (
    <div
      className={cn(
        'relative flex h-full min-h-0 w-full flex-1 flex-col bg-background text-foreground',
        className,
      )}
      data-file-editor
    >
      <div
        ref={host}
        className="min-h-0 w-full flex-1 bg-background text-foreground"
      />
      {!ready && (
        <div
          className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background p-4 text-sm text-muted-foreground"
          role="status"
        >
          {error ? (
            <>
              <span>{error}</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setAttempt((value) => value + 1)}
              >
                {t('editor_retry')}
              </Button>
            </>
          ) : (
            t('editor_loading')
          )}
        </div>
      )}
      {ready && (
        <CodeFileAnnotations
          codeEditor={editorRef.current!}
          monaco={monacoRef.current!}
          onLineSelectionEnd={props.onLineSelectionEnd}
          onLineCommentRequest={props.onLineCommentRequest}
          inlineAnnotation={props.inlineAnnotation}
          annotationHighlights={props.annotationHighlights}
        />
      )}
      {ready && (
        <div className="flex h-6 shrink-0 items-center justify-end gap-4 border-t px-3 text-xs text-muted-foreground">
          <span>
            {t('editor_position', { line: status.line, column: status.column })}
          </span>
          <span>UTF-8</span>
          <span>{status.eol}</span>
          <span>{status.language}</span>
        </div>
      )}
    </div>
  );
});
