import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import {
  FileDiff,
  PatchDiff,
  type DiffLineAnnotation,
  type FileDiffMetadata,
  type FileDiffProps,
  type SelectedLineRange,
} from '@pierre/diffs/react';
import {
  parseRenderablePatch,
  resolveDiffThemeName,
} from '@/features/git/lib/diff-rendering';
import { DiffWorkerPoolProvider } from '@/features/git/components/DiffWorkerPoolProvider';
import { cn } from '@/lib/utils';

type DiffLayout = 'split' | 'unified';
type LineDiffType = 'word-alt' | 'word' | 'char' | 'none';

export type PierreDiffViewerOptions = {
  layout: DiffLayout;
  wrap: boolean;
  lineDiffType: LineDiffType;
  expandUnchanged: boolean;
};

export type PierreDiffViewerAnnotation<T> = DiffLineAnnotation<T> & {
  /** Current and previous paths that identify the owning file. */
  filePaths: readonly string[];
};

export type PierreDiffViewerRevealRequest<T> = {
  annotation: PierreDiffViewerAnnotation<T>;
  requestId: number;
};

type PierreDiffViewerProps<T = undefined> = {
  patch: string;
  mode: 'single' | 'multi';
  options: PierreDiffViewerOptions;
  cacheScope?: string;
  className?: string;
  onLineSelectionEnd?: (selection: SelectedLineRange | null) => void;
  onLineComment?: (selection: SelectedLineRange) => void;
  /** Inline review row for single-file mode, rendered by Pierre below a line. */
  lineAnnotations?: DiffLineAnnotation<ReactNode>[];
  selectedLines?: SelectedLineRange | null;
  /**
   * `single` mode expects annotations to be pre-filtered to its one file.
   * `multi` mode routes them by `filePaths` to each parsed FileDiff.
   */
  annotations?: readonly PierreDiffViewerAnnotation<T>[];
  renderAnnotation?: (annotation: DiffLineAnnotation<T>) => ReactNode;
  /** Reveal this annotation when navigation originates outside the diff. */
  revealAnnotationRequest?: PierreDiffViewerRevealRequest<T>;
  /**
   * When true (multi mode only), each file becomes individually collapsible and
   * a "Collapse all / Expand all" control is shown. Used by the MR Hub diff
   * viewer so large MRs can be minimized in both unified and split layouts.
   */
  collapsibleFiles?: boolean;
};

const HIDE_DEFAULT_HEADER_CSS = `
[data-diffs-header] { display: none !important; }
`;

function fileDiffKey(fileDiff: FileDiffMetadata): string {
  return fileDiff.cacheKey ?? `${fileDiff.prevName ?? 'none'}:${fileDiff.name}`;
}

function fileDiffLabel(fileDiff: FileDiffMetadata): string {
  if (fileDiff.prevName && fileDiff.prevName !== fileDiff.name) {
    return `${fileDiff.prevName} → ${fileDiff.name}`;
  }
  return fileDiff.name;
}

function stripAnnotationPaths<T>(
  annotations: readonly PierreDiffViewerAnnotation<T>[] | undefined,
): DiffLineAnnotation<T>[] | undefined {
  if (!annotations?.length) return undefined;
  // A rest destructure would type the copy as `Omit<...>`, which TypeScript
  // cannot relate back to the conditional `metadata` of `DiffLineAnnotation<T>`
  // for a generic T. Copying and then deleting keeps the library's own type.
  return annotations.map((annotation) => {
    const stripped: DiffLineAnnotation<T> & { filePaths?: readonly string[] } = {
      ...annotation,
    };
    delete stripped.filePaths;
    return stripped;
  });
}

function annotationsForFile<T>(
  fileDiff: FileDiffMetadata,
  annotations: readonly PierreDiffViewerAnnotation<T>[] | undefined,
): DiffLineAnnotation<T>[] | undefined {
  if (!annotations?.length) return undefined;
  const filePaths = new Set(
    [fileDiff.name, fileDiff.prevName].filter((path): path is string =>
      Boolean(path),
    ),
  );
  return stripAnnotationPaths(
    annotations.filter((annotation) =>
      annotation.filePaths.some((path) => filePaths.has(path)),
    ),
  );
}

function AnnotatedFileDiff<T>({
  fileDiff,
  diffOptions,
  annotations,
  renderAnnotation,
}: {
  fileDiff: FileDiffMetadata;
  diffOptions: FileDiffProps<T>['options'];
  annotations?: readonly PierreDiffViewerAnnotation<T>[];
  renderAnnotation?: (annotation: DiffLineAnnotation<T>) => ReactNode;
}) {
  const lineAnnotations = useMemo(
    () => annotationsForFile(fileDiff, annotations),
    [annotations, fileDiff],
  );
  return (
    <FileDiff<T>
      fileDiff={fileDiff}
      options={diffOptions}
      lineAnnotations={lineAnnotations}
      renderAnnotation={renderAnnotation}
      style={{ display: 'block', minHeight: 0 }}
    />
  );
}

const DIFF_UNSAFE_CSS = `
/* The library derives its row colors on :host, each from an override it
   reads there: context, separator ("N unmodified lines"), buffer, line
   number and change colors. Set below :host, they never reached those rows,
   which kept the library's own greys. The viewer also fills its pane: past a
   short file's last line it shows the same canvas as the lines rather than
   the library's own white. */
:host {
  background-color: var(--background) !important;
  --diffs-light-bg: var(--background) !important;
  --diffs-dark-bg: var(--background) !important;
  --diffs-bg-context-override: var(--background);
  --diffs-bg-separator-override: var(--muted);
  --diffs-bg-buffer-override: var(--muted);
  --diffs-fg-number-override: var(--muted-foreground);
  /* Changed lines, hover and selection are mixes the library makes from the
     canvas toward a color, at its own tuned strengths (changes 15% in dark,
     9% in light). Hand it the theme's colors, not mixes of its own, or they
     dilute twice: the change colors also mark the lines, color their numbers
     and highlight changed words. */
  --diffs-addition-color-override: var(--success);
  --diffs-deletion-color-override: var(--destructive);
  --diffs-bg-hover-override: var(--foreground);
  --diffs-bg-selection-override: var(--primary);
  --diffs-bg-selection-number-override: var(--primary);
}
[data-diffs-header], [data-diff], [data-file], [data-error-wrapper], [data-virtualizer-buffer] {
  --diffs-bg: var(--background) !important;
  --diffs-light-bg: var(--background) !important;
  --diffs-dark-bg: var(--background) !important;
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;
  background-color: var(--background) !important;
}
[data-line][data-selected-line] {
  box-shadow: inset 2px 0 0 color-mix(in srgb, var(--primary) 70%, transparent);
}
[data-line-annotation], [data-gutter-buffer='annotation'] {
  --diffs-annotation-bg: var(--background);
}
[data-line-annotation][data-selected-line], [data-gutter-buffer='annotation'][data-selected-line] {
  --diffs-computed-selected-line-bg: var(--background);
  --diffs-computed-editor-active-line-bg: var(--background);
  --diffs-computed-hovered-line-bg: var(--background);
  --diffs-line-bg: var(--background);
  background-color: var(--background) !important;
}
/* The file header sits on the page like the app's other panel headers: the
   canvas, with a hairline under it, not a lighter card band. */
[data-diffs-header] {
  position: sticky !important;
  top: 0;
  z-index: 3;
  background-color: var(--background) !important;
  border-bottom: 1px solid var(--border) !important;
  min-height: 32px !important;
  padding-top: 4px !important;
  padding-bottom: 4px !important;
}
[data-virtualizer-buffer='before'] {
  display: none !important;
  height: 0 !important;
  min-height: 0 !important;
}
`;

// Pierre positions the utility slot over the line number. Reserve a separate
// lane so the comment action never obscures the number on hover.
const GUTTER_UTILITY_CSS = `
[data-column-number], [data-gutter-buffer] {
  padding-left: 34px;
}
[data-column-number] [data-gutter-utility-slot] {
  left: 5px;
  right: auto;
  align-items: center;
  justify-content: flex-start;
  z-index: 2;
}
`;

function PierreDiffViewerInner<T>({
  patch,
  mode,
  options,
  cacheScope = 'git-panel',
  className,
  onLineSelectionEnd,
  onLineComment,
  lineAnnotations,
  selectedLines,
  annotations,
  renderAnnotation,
  revealAnnotationRequest,
  collapsibleFiles = false,
}: PierreDiffViewerProps<T>) {
  const { t } = useTranslation('chat');
  const theme = resolveDiffThemeName();
  const collapsible = collapsibleFiles && mode === 'multi';
  const hasGutterUtility = Boolean(onLineComment);
  const diffOptions = {
    theme,
    diffStyle: options.layout,
    overflow: options.wrap ? ('wrap' as const) : ('scroll' as const),
    lineDiffType: options.lineDiffType,
    maxLineDiffLength: 2_000,
    hunkSeparators: 'line-info-basic' as const,
    collapsedContextThreshold: 24,
    expandUnchanged: options.expandUnchanged,
    enableLineSelection: Boolean(onLineSelectionEnd),
    enableGutterUtility: hasGutterUtility,
    onLineSelectionEnd,
    unsafeCSS: [
      DIFF_UNSAFE_CSS,
      hasGutterUtility ? GUTTER_UTILITY_CSS : '',
      collapsible ? HIDE_DEFAULT_HEADER_CSS : '',
    ].join(''),
  };

  const singleAnnotations = useMemo(
    () => stripAnnotationPaths(annotations),
    [annotations],
  );

  const renderGutterUtility = useCallback(
    (getHoveredLine: () => { lineNumber: number; side: 'additions' | 'deletions' } | undefined) => {
      // Pierre creates the slot before hover; the getter is current when clicked.
      if (!onLineComment) return null;
      return (
        <button
          type="button"
          className="flex size-5 items-center justify-center rounded-md bg-foreground text-background shadow-xs hover:bg-foreground/90 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
          title={t('annotation_add_line_comment')}
          aria-label={t('annotation_add_line_comment')}
          onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
          onClick={(event) => {
            event.stopPropagation();
            const hovered = getHoveredLine();
            if (hovered) onLineComment({ start: hovered.lineNumber, end: hovered.lineNumber, side: hovered.side, endSide: hovered.side });
          }}
        >
          <Plus aria-hidden className="size-4" strokeWidth={2.5} />
        </button>
      );
    },
    [onLineComment, t],
  );

  const renderable = useMemo(
    () => (mode === 'multi' ? parseRenderablePatch(patch, cacheScope) : null),
    [cacheScope, mode, patch],
  );

  if (!patch.trim()) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-xs text-muted-foreground">
        {t('no_changes')}
      </div>
    );
  }

  if (mode === 'single') {
    if (lineAnnotations !== undefined) {
      return (
        <PatchDiff<ReactNode>
          patch={patch}
          options={diffOptions}
          lineAnnotations={lineAnnotations}
          selectedLines={selectedLines}
          renderAnnotation={(annotation) => annotation.metadata}
          renderGutterUtility={onLineComment ? renderGutterUtility : undefined}
          className={cn('h-full', className)}
          style={{ height: '100%' }}
        />
      );
    }

    return (
      <PatchDiff<T>
        patch={patch}
        options={diffOptions}
        lineAnnotations={singleAnnotations}
        selectedLines={selectedLines}
        renderAnnotation={renderAnnotation}
        renderGutterUtility={onLineComment ? renderGutterUtility : undefined}
        className={cn('h-full', className)}
        style={{ height: '100%' }}
      />
    );
  }

  if (!renderable) return null;

  if (renderable.kind === 'raw') {
    return (
      <div className="h-full overflow-auto bg-background p-3">
        <p className="mb-2 text-xs text-warning">{renderable.reason}</p>
        <pre className="whitespace-pre-wrap rounded border border-border/50 bg-muted/30 p-3 text-xs">
          {renderable.text}
        </pre>
      </div>
    );
  }

  if (collapsible) {
    return (
      <CollapsibleFileList
        files={renderable.files}
        diffOptions={diffOptions}
        annotations={annotations}
        renderAnnotation={renderAnnotation}
        revealAnnotationRequest={revealAnnotationRequest}
        className={className}
      />
    );
  }

  return (
    <div
      className={cn('h-full min-h-0 overflow-auto bg-background', className)}
    >
      {renderable.files.map((fileDiff) => (
        <AnnotatedFileDiff<T>
          key={fileDiffKey(fileDiff)}
          fileDiff={fileDiff}
          diffOptions={diffOptions}
          annotations={annotations}
          renderAnnotation={renderAnnotation}
        />
      ))}
    </div>
  );
}

function CollapsibleFileList<T>({
  files,
  diffOptions,
  annotations,
  renderAnnotation,
  revealAnnotationRequest,
  className,
}: {
  files: FileDiffMetadata[];
  diffOptions: FileDiffProps<T>['options'];
  annotations?: readonly PierreDiffViewerAnnotation<T>[];
  renderAnnotation?: (annotation: DiffLineAnnotation<T>) => ReactNode;
  revealAnnotationRequest?: PierreDiffViewerRevealRequest<T>;
  className?: string;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const keys = useMemo(() => files.map(fileDiffKey), [files]);
  const allCollapsed = keys.length > 0 && keys.every((k) => collapsed[k]);

  useEffect(() => {
    const target = revealAnnotationRequest?.annotation;
    if (!target) return;
    const fileIndex = files.findIndex((file) =>
      target.filePaths.some(
        (path) => path === file.name || path === file.prevName,
      ),
    );
    const key = keys[fileIndex];
    if (!key) return;
    setCollapsed((current) =>
      current[key] ? { ...current, [key]: false } : current,
    );
  }, [files, keys, revealAnnotationRequest]);

  const toggleAll = useCallback(() => {
    const next = !allCollapsed;
    setCollapsed(Object.fromEntries(keys.map((k) => [k, next])));
  }, [allCollapsed, keys]);

  return (
    <div
      className={cn('h-full min-h-0 overflow-auto bg-background', className)}
    >
      <div className="sticky top-0 z-5 flex items-center justify-between border-b border-border bg-card px-3 py-1.5">
        <span className="text-2xs text-muted-foreground">
          {files.length} {files.length === 1 ? 'file' : 'files'}
        </span>
        <button
          type="button"
          onClick={toggleAll}
          className="rounded px-1.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
        >
          {allCollapsed ? 'Expand all' : 'Collapse all'}
        </button>
      </div>
      {files.map((fileDiff, index) => {
        const key = keys[index];
        const isCollapsed = !!collapsed[key];
        return (
          <div key={key} className="border-b border-border/60">
            <button
              type="button"
              onClick={() =>
                setCollapsed((prev) => ({ ...prev, [key]: !isCollapsed }))
              }
              className="sticky top-[33px] z-3 flex w-full items-center gap-1.5 bg-card px-2 py-1 text-left font-mono text-2xs text-foreground transition-colors hover:bg-hover"
            >
              {isCollapsed ? (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate">{fileDiffLabel(fileDiff)}</span>
            </button>
            {!isCollapsed ? (
              <AnnotatedFileDiff<T>
                fileDiff={fileDiff}
                diffOptions={diffOptions}
                annotations={annotations}
                renderAnnotation={renderAnnotation}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function PierreDiffViewer<T = undefined>(
  props: PierreDiffViewerProps<T>,
) {
  return (
    <DiffWorkerPoolProvider>
      <PierreDiffViewerInner<T> {...props} />
    </DiffWorkerPoolProvider>
  );
}
