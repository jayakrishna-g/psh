import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { editor } from "monaco-editor";
import { AnnotationIcon } from "@/features/chat/annotations/annotation-icon";

export type CodeFileLineSelection = { start: number; end: number };
export type CodeFileInlineAnnotation = CodeFileLineSelection & {
  key?: string;
  content: ReactNode;
};
export type CodeFileAnnotationProps = {
  onLineSelectionEnd?: (selection: CodeFileLineSelection | null) => void;
  onLineCommentRequest?: (lineNumber: number) => void;
  inlineAnnotation?: CodeFileInlineAnnotation | null;
  annotationHighlights?: readonly CodeFileInlineAnnotation[];
};

/** Keep React's form state inside a stable Monaco view zone, not in the model. */
function AnnotationZone({
  codeEditor,
  annotation,
}: {
  codeEditor: editor.IStandaloneCodeEditor;
  annotation: CodeFileInlineAnnotation;
}) {
  const [nodes] = useState(() => ({
    zone: document.createElement("div"),
    content: document.createElement("div"),
  }));
  const [positioned, setPositioned] = useState(false);
  useLayoutEffect(() => {
    let active = true;
    // As in Monaco's native zone widgets, reserve space with a view zone but
    // render interactive content in an overlay, above the text hit-test layer
    // and outside the view-zones container's aria-hidden subtree.
    nodes.content.className = "zone-widget";
    nodes.content.style.display = "none";
    const layout = () => {
      const info = codeEditor.getLayoutInfo();
      nodes.content.style.left = `${info.contentLeft}px`;
      nodes.content.style.width = `${info.contentWidth}px`;
    };
    layout();
    const layoutSubscription = codeEditor.onDidLayoutChange(layout);
    const zone: editor.IViewZone = {
      afterLineNumber: annotation.end,
      heightInPx: 36,
      domNode: nodes.zone,
      suppressMouseDown: false,
      // Monaco initially hides new zones until its next render. Mounting the
      // form before then loses autofocus and exposes a zero-sized hover target.
      onDomNodeTop: (top) => {
        const visible = nodes.zone.hasAttribute("monaco-visible-view-zone");
        nodes.content.style.top = `${top}px`;
        nodes.content.style.display = visible ? "block" : "none";
        if (visible) {
          queueMicrotask(() => {
            if (active) setPositioned(true);
          });
        }
      },
    };
    let zoneId = "";
    codeEditor.changeViewZones((accessor) => {
      zoneId = accessor.addZone(zone);
    });
    const widget: editor.IOverlayWidget = {
      getId: () => `cairnly-file-annotation-${zoneId}`,
      getDomNode: () => nodes.content,
      getPosition: () => null,
    };
    codeEditor.addOverlayWidget(widget);
    const observer = new ResizeObserver(() => {
      const height = Math.ceil(nodes.content.getBoundingClientRect().height);
      if (height > 0 && height !== zone.heightInPx) {
        zone.heightInPx = height;
        codeEditor.changeViewZones((accessor) => accessor.layoutZone(zoneId));
      }
    });
    observer.observe(nodes.content);
    return () => {
      active = false;
      observer.disconnect();
      layoutSubscription.dispose();
      codeEditor.removeOverlayWidget(widget);
      codeEditor.changeViewZones((accessor) => accessor.removeZone(zoneId));
    };
  }, [annotation.end, codeEditor, nodes]);

  return positioned
    ? createPortal(
        <div
          data-code-annotation-zone
          className="bg-background font-sans text-sm text-foreground"
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {annotation.content}
        </div>,
        nodes.content,
      )
    : null;
}

/** Source comments use Monaco widgets; Git diffs retain their Pierre slots. */
export function CodeFileAnnotations({
  codeEditor,
  monaco,
  ...props
}: CodeFileAnnotationProps & {
  codeEditor: editor.IStandaloneCodeEditor;
  monaco: typeof import("monaco-editor");
}) {
  const { t } = useTranslation("chat");
  const propsRef = useRef(props);
  useLayoutEffect(() => {
    propsRef.current = props;
  });
  const [glyphNode] = useState(() => document.createElement("div"));
  const hoveredLine = useRef<number | null>(null);
  const [hoverVisible, setHoverVisible] = useState(false);
  const canComment = Boolean(props.onLineCommentRequest);
  const requestComment = (line: number) => {
    const selection = codeEditor.getSelection();
    if (
      selection &&
      !selection.isEmpty() &&
      propsRef.current.onLineSelectionEnd &&
      line >= selection.startLineNumber &&
      line <= selection.endLineNumber
    ) {
      propsRef.current.onLineSelectionEnd({
        start: selection.startLineNumber,
        end:
          selection.endLineNumber > selection.startLineNumber &&
          selection.endColumn === 1
            ? selection.endLineNumber - 1
            : selection.endLineNumber,
      });
    } else {
      propsRef.current.onLineCommentRequest?.(line);
    }
  };
  const requestRef = useRef(requestComment);
  useLayoutEffect(() => {
    requestRef.current = requestComment;
  });

  useEffect(() => {
    codeEditor.updateOptions({ glyphMargin: canComment });
    if (!canComment) return;
    const widget: editor.IGlyphMarginWidget = {
      getId: () => "cairnly-file-line-comment",
      getDomNode: () => glyphNode,
      getPosition: () => ({
        lane: monaco.editor.GlyphMarginLane.Center,
        zIndex: 0,
        range: new monaco.Range(
          hoveredLine.current ?? 1,
          1,
          hoveredLine.current ?? 1,
          1,
        ),
      }),
    };
    codeEditor.addGlyphMarginWidget(widget);
    const hide = () => {
      hoveredLine.current = null;
      setHoverVisible(false);
    };
    const subscriptions = [
      codeEditor.onMouseMove(({ target }) => {
        if (target.element && glyphNode.contains(target.element)) return;
        const line = target.position?.lineNumber;
        const type = monaco.editor.MouseTargetType;
        if (
          !line ||
          ![
            type.CONTENT_TEXT,
            type.CONTENT_EMPTY,
            type.GUTTER_LINE_NUMBERS,
            type.GUTTER_GLYPH_MARGIN,
            type.GUTTER_LINE_DECORATIONS,
          ].includes(target.type)
        ) {
          hide();
          return;
        }
        hoveredLine.current = line;
        codeEditor.layoutGlyphMarginWidget(widget);
        setHoverVisible(true);
      }),
      codeEditor.onMouseLeave(hide),
      codeEditor.onDidScrollChange(hide),
      codeEditor.addAction({
        id: "cairnly.add-file-comment",
        label: t("annotation_add_line_comment"),
        contextMenuGroupId: "navigation",
        contextMenuOrder: 10,
        run: () =>
          requestRef.current(codeEditor.getSelection()?.startLineNumber ?? 1),
      }),
    ];
    return () => {
      subscriptions.forEach((subscription) => subscription.dispose());
      codeEditor.removeGlyphMarginWidget(widget);
    };
  }, [canComment, codeEditor, glyphNode, monaco, t]);

  useEffect(() => {
    const annotations = [...(props.annotationHighlights ?? [])];
    if (props.inlineAnnotation) annotations.push(props.inlineAnnotation);
    const decorations = codeEditor.createDecorationsCollection(
      annotations.map((annotation) => ({
        range: new monaco.Range(annotation.start, 1, annotation.end, 1),
        options: {
          isWholeLine: true,
          className: "cairnly-file-annotation-line",
          stickiness:
            monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      })),
    );
    return () => decorations.clear();
  }, [codeEditor, monaco, props.annotationHighlights, props.inlineAnnotation]);

  return (
    <>
      {canComment &&
        hoverVisible &&
        createPortal(
          // Monaco sizes the node to the glyph margin cell (and sets its
          // display), so centre a small square in it, drawn like the diff
          // viewer's line comment button (PierreDiffViewer).
          <div className="flex size-full items-center justify-center">
            <button
              type="button"
              data-file-line-comment
              className="flex size-[18px] shrink-0 items-center justify-center rounded-[5px] bg-foreground text-background shadow-xs hover:bg-foreground/85 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3"
              aria-label={t("annotation_add_line_comment")}
              title={t("annotation_add_line_comment")}
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onMouseDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={(event) => {
                event.stopPropagation();
                if (hoveredLine.current) requestRef.current(hoveredLine.current);
              }}
            >
              <AnnotationIcon data-icon="inline-start" aria-hidden />
            </button>
          </div>,
          glyphNode,
        )}
      {props.annotationHighlights?.map((annotation, index) => (
        <AnnotationZone
          key={`saved:${annotation.key ?? index}`}
          codeEditor={codeEditor}
          annotation={annotation}
        />
      ))}
      {props.inlineAnnotation && (
        <AnnotationZone
          key="draft"
          codeEditor={codeEditor}
          annotation={props.inlineAnnotation}
        />
      )}
    </>
  );
}
