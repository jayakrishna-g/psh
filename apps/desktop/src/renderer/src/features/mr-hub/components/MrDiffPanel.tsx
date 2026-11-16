import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useMrSpaceQuery } from '../hooks/use-mr-space-query';
import type { DiffLineAnnotation } from '@pierre/diffs/react';
import { Badge } from '@/ui/badge';
import { Skeleton } from '@/ui/skeleton';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/ui/card';
import { ScrollArea } from '@/ui/scroll-area';
import { Separator } from '@/ui/separator';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import {
  PierreDiffViewer,
  type PierreDiffViewerRevealRequest,
} from '@/features/git/components/PierreDiffViewer';
import { MrInlineCommentComposer } from './MrInlineCommentComposer';
import { useActiveSpace, useActiveSpaceRuntimeUrl } from '@/providers/space-provider';
import { useSpaceMrReviewView } from '@/features/spaces/use-space-page-view';
import { fetchMrChanges } from '../api';
import { assembleFilePatch, assembleUnifiedPatch } from '../lib/assemble-patch';
import { changeDisplayPath, isLargeMr } from '../lib/mr-diff-config';
import {
  reviewThreadsToAnnotations,
  type ReviewThread,
} from '../lib/review-discussions';
import {
  applyReviewNavigationSelection,
  revealReviewElementWhenReady,
} from '../lib/review-navigation';
import type { MergeRequestChange, MergeRequestSummary } from '../types';
import { MrChangeFileTree } from './MrChangeFileTree';
import { MrInlineReviewThread } from './MrInlineReviewThread';
import { useMrReviewDiscussions } from '../hooks/use-mr-review-discussions';

const NO_CHANGES: MergeRequestChange[] = [];

export type MrReviewNavigationRequest = {
  threadId: string;
  requestId: number;
};

interface MrDiffPanelProps {
  mr: MergeRequestSummary;
  reviewKey?: string;
  navigationRequest?: MrReviewNavigationRequest | null;
}

export function MrDiffPanel({ mr, reviewKey, navigationRequest }: MrDiffPanelProps) {
  const runtimeUrl = useActiveSpaceRuntimeUrl();
  const { activeSpace } = useActiveSpace();
  const [{ layout, selectedPath: rememberedPath }, updateView] = useSpaceMrReviewView(activeSpace, reviewKey ?? `${mr.project_id}!${mr.iid}:reviewer`);
  const setLayout = (layout: 'unified' | 'split') => updateView(view => ({ ...view, layout }));
  const setSelectedPath = useCallback((selectedPath: string | null) => updateView(view => ({
    ...view, selectedPath,
  })), [updateView]);
  const reviewThreadElements = useRef(new Map<string, HTMLDivElement>());
  const handledNavigationRequestKey = useRef<string | null>(null);
  const cancelReviewReveal = useRef<(() => void) | null>(null);

  const query = useMrSpaceQuery({
    resource: ['changes', mr.project_id, mr.iid],
    queryKey: ['mr-hub', 'changes', runtimeUrl, mr.project_id, mr.iid],
    queryFn: () =>
      runtimeUrl
        ? fetchMrChanges(runtimeUrl, mr.project_id, mr.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl,
    staleTime: 60_000,
  });
  const { query: discussionsQuery, inlineThreads } = useMrReviewDiscussions(mr);

  const changes = query.data?.changes ?? NO_CHANGES;
  const lazyLoad = isLargeMr(changes);
  // Validate before rendering an actionable comment target. A missing cache
  // must not erase the remembered choice; only an available file list can do so.
  const selectedPath = rememberedPath && changes.some(change => changeDisplayPath(change) === rememberedPath)
    ? rememberedPath : lazyLoad ? changeDisplayPath(changes[0]!) : null;
  const selectedPathRef = useRef(selectedPath);
  useLayoutEffect(() => {
    selectedPathRef.current = selectedPath;
  });
  const diffTitle = lazyLoad
    ? (selectedPath ?? 'Changed files')
    : 'All changed files';

  useEffect(() => {
    if (query.data && selectedPath !== rememberedPath) setSelectedPath(selectedPath);
  }, [query.data, selectedPath, rememberedPath, setSelectedPath]);

  const patch = useMemo(
    () => (changes.length > 0 ? assembleUnifiedPatch(changes) : ''),
    [changes],
  );

  const selectedPatch = useMemo(() => {
    if (!lazyLoad || !selectedPath) return '';
    const change = changes.find(
      (item) => changeDisplayPath(item) === selectedPath,
    );
    return change ? assembleFilePatch(change) : '';
  }, [changes, lazyLoad, selectedPath]);

  const inlineAnnotations = useMemo(
    () => reviewThreadsToAnnotations(inlineThreads),
    [inlineThreads],
  );
  const selectedAnnotations = useMemo(
    () =>
      selectedPath
        ? inlineAnnotations.filter((annotation) =>
            annotation.filePaths.includes(selectedPath),
          )
        : [],
    [inlineAnnotations, selectedPath],
  );
  const revealAnnotationRequest = useMemo<
    PierreDiffViewerRevealRequest<ReviewThread> | undefined
  >(() => {
    if (!navigationRequest) return undefined;
    const annotation = inlineAnnotations.find(
      (item) => item.metadata.id === navigationRequest.threadId,
    );
    return annotation
      ? { annotation, requestId: navigationRequest.requestId }
      : undefined;
  }, [inlineAnnotations, navigationRequest]);
  const registerReviewThreadElement = useCallback(
    (threadId: string, element: HTMLDivElement | null) => {
      if (!element) {
        reviewThreadElements.current.delete(threadId);
        return;
      }
      reviewThreadElements.current.set(threadId, element);
    },
    [],
  );
  const renderReviewThread = useCallback(
    (annotation: DiffLineAnnotation<ReviewThread>) => (
      <MrInlineReviewThread
        thread={annotation.metadata}
        readOnly={query.readOnly || discussionsQuery.readOnly}
        onElementChange={registerReviewThreadElement}
      />
    ),
    [registerReviewThreadElement, query.readOnly, discussionsQuery.readOnly],
  );
  const selectFile = useCallback((path: string) => {
    cancelReviewReveal.current?.();
    cancelReviewReveal.current = null;
    selectedPathRef.current = path;
    setSelectedPath(path);
  }, [setSelectedPath]);

  useEffect(
    () => () => {
      cancelReviewReveal.current?.();
    },
    [],
  );

  useEffect(() => {
    const target = revealAnnotationRequest?.annotation;
    if (!target) return;
    const threadId = target.metadata.id;
    const requestKey = `${mr.project_id}:${mr.iid}:${revealAnnotationRequest.requestId}:${threadId}`;
    const targetPath = lazyLoad
      ? (changes
          .map(changeDisplayPath)
          .find((path) => target.filePaths.includes(path)) ?? null)
      : null;
    if (lazyLoad && !targetPath) return;

    const nextSelection = applyReviewNavigationSelection(
      {
        selectedPath: selectedPathRef.current,
        handledRequestKey: handledNavigationRequestKey.current,
      },
      requestKey,
      targetPath,
    );
    if (nextSelection.handledRequestKey === handledNavigationRequestKey.current)
      return;
    handledNavigationRequestKey.current = nextSelection.handledRequestKey;
    if (nextSelection.selectedPath !== selectedPathRef.current) {
      selectedPathRef.current = nextSelection.selectedPath;
      setSelectedPath(nextSelection.selectedPath);
    }

    cancelReviewReveal.current?.();
    cancelReviewReveal.current = revealReviewElementWhenReady(
      () => reviewThreadElements.current.get(threadId) ?? null,
    );
  }, [changes, lazyLoad, mr.iid, mr.project_id, revealAnnotationRequest]);

  return (
    <Card className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-none border-0 bg-transparent shadow-none">
      <CardHeader className="min-h-10 shrink-0 rounded-none border-b border-border/70 px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <CardTitle className="truncate font-mono text-xs" title={diffTitle}>
              {diffTitle}
            </CardTitle>
            <Badge variant="outline" className="shrink-0 font-normal">
              {changes.length} {changes.length === 1 ? 'file' : 'files'}
            </Badge>
          </div>
          <ToggleGroup
            type="single"
            value={layout}
            onValueChange={(value) =>
              value && setLayout(value as 'unified' | 'split')
            }
            variant="default"
            size="sm"
            aria-label="Diff layout"
            className="shrink-0"
          >
            {(['unified', 'split'] as const).map((l) => (
              <ToggleGroupItem
                key={l}
                value={l}
                className="h-6 px-2 text-xs capitalize"
              >
                {l}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <MrInlineCommentComposer
            mr={mr}
            diffHeadSha={query.data?.diff_refs?.head_sha ?? query.data?.sha ?? null}
            runtimeUrl={runtimeUrl}
            filePath={selectedPath}
            readOnly={query.readOnly || discussionsQuery.readOnly}
            onPosted={() => discussionsQuery.refetch()}
          />
        </div>
      </CardHeader>

      <CardContent className="flex min-h-0 flex-1 overflow-hidden p-0">
        {query.isPending && query.isFetching && !query.data ? (
          <div className="flex flex-1 flex-col gap-3 p-4">
            <Skeleton className="h-32 rounded-md" />
            <Skeleton className="h-48 rounded-md" />
          </div>
        ) : query.isError && !query.data ? (
          <div className="flex-1 p-4">
            <Alert variant="destructive">
              <AlertTitle>Could not load changes</AlertTitle>
              <AlertDescription>
                {(query.error as Error)?.message || 'Failed to load changes'}
              </AlertDescription>
            </Alert>
          </div>
        ) : !query.data ? (
          <div className="flex-1 p-4"><Alert><AlertDescription>Connect this Space to load the diff.</AlertDescription></Alert></div>
        ) : changes.length === 0 ? (
          <div className="flex-1 p-4">
            <Alert>
              <AlertDescription>
                No file changes returned for this merge request.
              </AlertDescription>
            </Alert>
          </div>
        ) : (
          <>
            <aside className="w-56 shrink-0 bg-muted/20 min-h-0 overflow-hidden">
              <MrChangeFileTree
                changes={changes}
                selectedPath={selectedPath}
                onSelect={selectFile}
              />
            </aside>
            <Separator orientation="vertical" className="h-full" />
            <ScrollArea className="min-w-0 flex-1">
              {lazyLoad ? (
                selectedPatch ? (
                  <PierreDiffViewer<ReviewThread>
                    patch={selectedPatch}
                    mode="single"
                    cacheScope={`mr-${mr.project_id}-${mr.iid}-${selectedPath}`}
                    annotations={selectedAnnotations}
                    renderAnnotation={renderReviewThread}
                    revealAnnotationRequest={revealAnnotationRequest}
                    options={{
                      layout,
                      wrap: true,
                      lineDiffType: 'word',
                      expandUnchanged: false,
                    }}
                  />
                ) : (
                  <div className="flex h-full items-center justify-center p-8 text-xs text-muted-foreground">
                    Select a changed file to view its diff.
                  </div>
                )
              ) : (
                <PierreDiffViewer<ReviewThread>
                  patch={patch}
                  mode="multi"
                  collapsibleFiles
                  cacheScope={`mr-${mr.project_id}-${mr.iid}`}
                  annotations={inlineAnnotations}
                  renderAnnotation={renderReviewThread}
                  revealAnnotationRequest={revealAnnotationRequest}
                  options={{
                    layout,
                    wrap: true,
                    lineDiffType: 'word',
                    expandUnchanged: false,
                  }}
                />
              )}
            </ScrollArea>
          </>
        )}
      </CardContent>
      {lazyLoad && changes.length > 0 ? (
        <CardFooter className="border-t px-3 py-1 text-xs text-muted-foreground">
          Large MR — showing one file at a time. Pick another file in the tree
          to load its diff.
        </CardFooter>
      ) : null}
    </Card>
  );
}
