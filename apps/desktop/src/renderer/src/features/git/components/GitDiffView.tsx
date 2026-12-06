/**
 * GitDiffView — fetches the selected file patch and hands rendering to the
 * shared `PierreDiffViewer` wrapper around `@pierre/diffs`.
 *
 * Data source: the new `gitFilePatch` IPC returns a raw unified-diff patch
 * string (output of `git diff [-U999999] <comparison-ref> -- <file>` for tracked files,
 * `git diff --no-index /dev/null <file>` for untracked). `PierreDiffViewer`
 * uses the library for parsing, highlighting, and layout.
 *
 * Header toggles:
 *   - "Show full file" — re-fetches with `fullContext=true` (-U999999) so
 *     unmodified lines are visible too. Without this, `git diff` only shows
 *     hunks plus 3 lines of context.
 *   - "Split / Stacked" — flips between side-by-side and unified layouts.
 *     Persisted in localStorage so the choice sticks across reloads.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { MessageSquarePlus, GitBranch, MinusIcon, PlusIcon, Undo2Icon } from 'lucide-react';
import type { SelectedLineRange } from '@pierre/diffs/react';
import { Skeleton } from '@/ui/skeleton';
import { Button } from '@/ui/button';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { getElectronAPI } from '@/lib/rpc';
import { useGitFilePatch } from '@/features/git/hooks/use-git-file-patch';
import { RuntimeGitClient } from 'cairnly-runtime-bindings/git';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { invalidateGitWorkspace } from '@/features/git/state/git-queries';
import { notify } from '@/features/notifications/notification-toast';
import { PierreDiffViewer } from './PierreDiffViewer';
import { sourceControlDiffContext } from '../lib/diff-context';
import {
  AnnotationAction,
  AnnotationHighlightMarker,
  AnnotationInlineComposer,
  type RetainedAnnotation,
} from '@/features/chat/components/annotation-composer-popover';
import { sha256Text } from '@/features/chat/annotations/annotation-utils';
import { parseAnnotationDiff, selectedDiffText } from '@/features/chat/annotations/diff-selection';
import {
  applyAnnotationLifecycleEvent,
  retainAnnotationReference,
  subscribeAnnotationLifecycle,
} from '@/features/chat/annotations/annotation-lifecycle';
import type { GitFile } from '@shared/git-types';

export type GitDiffLayout = 'split' | 'stacked';
export type GitLineDiffType = 'word-alt' | 'word' | 'char' | 'none';

export type GitDiffViewOptions = {
  layout: GitDiffLayout;
  fullContext: boolean;
  wrap: boolean;
  lineDiffType: GitLineDiffType;
};

type GitDiffViewProps = {
  workspaceId: string;
  selectedFile: GitFile | null;
  comparisonRef: string;
  options: GitDiffViewOptions;
  paneId?: string;
};

type SelectedDiffAnnotation = {
  side: 'additions' | 'deletions';
  start: number;
  end: number;
  quotedText: string;
};

export function GitDiffView({
  workspaceId,
  selectedFile,
  comparisonRef,
  options,
  paneId,
}: GitDiffViewProps) {
  const { t } = useTranslation('chat');
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const queryClient = useQueryClient();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [patchSha256, setPatchSha256] = useState<string | null>(null);
  const [annotationSelection, setAnnotationSelection] = useState<SelectedDiffAnnotation | null>(null);
  const [annotationHighlights, setAnnotationHighlights] = useState<Array<
    SelectedDiffAnnotation & RetainedAnnotation
  >>([]);
  const visibleAnnotationHighlights = useMemo(
    () => annotationHighlights.filter((annotation) => annotation.present),
    [annotationHighlights],
  );

  const fileMutation = useMutation({
    mutationFn: async ({ file, action }: { file: GitFile; action: 'stage' | 'unstage' | 'revert' }) => {
      if (!runtimeUrl) throw new Error('Workspace Runtime is disconnected.');
      const client = new RuntimeGitClient(runtimeUrl, workspaceId, file.repositoryPath);
      if (action === 'stage') {
        await client.stage(file.old_path ? [file.old_path, file.path] : [file.path]);
      } else if (action === 'unstage') {
        await client.unstage([file.path]);
      } else {
        await client.discard([{ path: file.path, status: file.status }], 'unstaged');
      }
    },
    onError: (error) => notify.danger(error instanceof Error ? error.message : String(error)),
    onSettled: () => invalidateGitWorkspace(queryClient, workspaceId, 'index', runtimeUrl ?? undefined),
  });

  const { data: patch, isLoading, isError } = useGitFilePatch(
    workspaceId,
    selectedFile?.path ?? null,
    selectedFile?.status ?? '',
    options.fullContext,
    comparisonRef,
    selectedFile?.repositoryPath,
    selectedFile?.area,
  );

  const annotationFile = useMemo(() => parseAnnotationDiff(patch), [patch]);
  const diffContext = selectedFile ? sourceControlDiffContext(selectedFile, comparisonRef) : null;
  const canAnnotate = Boolean(paneId && patchSha256 && diffContext?.workspacePath && patch?.trim());
  const canAnnotateFile = Boolean(paneId && diffContext?.workspacePath && selectedFile?.status !== 'D');

  useEffect(() => {
    let cancelled = false;
    setAnnotationSelection(null);
    setAnnotationHighlights([]);
    setPatchSha256(null);
    if (!patch) return undefined;
    void sha256Text(patch).then((value) => {
      if (!cancelled) setPatchSha256(value);
    });
    return () => {
      cancelled = true;
    };
  }, [patch]);

  useEffect(() => subscribeAnnotationLifecycle((event) => {
    setAnnotationHighlights((current) => applyAnnotationLifecycleEvent(current, event));
  }), []);

  const handleLineSelection = useCallback((selection: SelectedLineRange | null) => {
    if (!selection || !annotationFile) {
      setAnnotationSelection(null);
      return;
    }
    const side = selection.side ?? selection.endSide ?? 'additions';
    if (selection.endSide && selection.side && selection.endSide !== selection.side) {
      setAnnotationSelection(null);
      notify.info(t('annotation_diff_single_side'));
      return;
    }
    const start = Math.min(selection.start, selection.end);
    const end = Math.max(selection.start, selection.end);
    const quotedText = selectedDiffText(annotationFile, side, start, end);
    if (!quotedText) {
      setAnnotationSelection(null);
      return;
    }
    setAnnotationSelection({ side, start, end, quotedText });
  }, [annotationFile, t]);

  const handleRevert = async () => {
    if (!selectedFile || !diffContext?.canRevert || fileMutation.isPending) return;
    if (!await confirm({
      title: t('git_ui_discard_unstaged_changes'),
      description: t('git_discard_description', { count: 1 }),
      confirmLabel: t('discard'),
      variant: 'destructive',
    })) return;
    fileMutation.mutate({ file: selectedFile, action: 'revert' });
  };

  if (!selectedFile) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center select-none p-8 text-center">
        <GitBranch className="mb-3 h-8 w-8 text-muted-foreground/30" />
        <p className="text-sm text-muted-foreground">{t('select_file_view_diff')}</p>
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-background">
      {confirmDialog}
      <div className="flex-1 min-h-0 overflow-auto">
        {isLoading ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
          </div>
        ) : isError || patch == null ? (
          <div className="flex items-center justify-center p-8">
            <p className="text-xs text-destructive">{t('failed_load_diff')}</p>
          </div>
        ) : patch.trim() === '' ? (
          <div className="flex items-center justify-center p-8">
            <p className="text-xs text-muted-foreground">{t('no_changes')}</p>
          </div>
        ) : (
          <PierreDiffViewer
            patch={patch}
            mode="single"
            options={{
              layout: options.layout === 'split' ? 'split' : 'unified',
              wrap: options.wrap,
              lineDiffType: options.lineDiffType,
              expandUnchanged: options.fullContext,
            }}
            cacheScope={`${workspaceId}:${selectedFile.repositoryPath ?? '.'}:${selectedFile.area ?? 'all'}:${selectedFile.path}:${options.fullContext}`}
            onLineSelectionEnd={canAnnotate ? handleLineSelection : undefined}
            onLineComment={canAnnotate ? handleLineSelection : undefined}
            selectedLines={annotationSelection
              ? {
                  start: annotationSelection.start,
                  end: annotationSelection.end,
                  side: annotationSelection.side,
                  endSide: annotationSelection.side,
                }
              : visibleAnnotationHighlights.length > 0
                ? {
                    start: visibleAnnotationHighlights[visibleAnnotationHighlights.length - 1]!.start,
                    end: visibleAnnotationHighlights[visibleAnnotationHighlights.length - 1]!.end,
                    side: visibleAnnotationHighlights[visibleAnnotationHighlights.length - 1]!.side,
                    endSide: visibleAnnotationHighlights[visibleAnnotationHighlights.length - 1]!.side,
                  }
                : null}
            lineAnnotations={paneId && patchSha256 && diffContext?.workspacePath
              ? [
                  ...visibleAnnotationHighlights.map((annotation) => ({
                    side: annotation.side,
                    lineNumber: annotation.end,
                    metadata: <AnnotationHighlightMarker paneId={paneId} annotation={annotation} />,
                  })),
                  ...(annotationSelection
                    ? [{
                        side: annotationSelection.side,
                        lineNumber: annotationSelection.end,
                        metadata: (
                          <AnnotationInlineComposer
                            paneId={paneId}
                            draft={{
                              quotedText: annotationSelection.quotedText,
                              target: {
                                kind: 'diff',
                                path: diffContext!.workspacePath!,
                                comparisonRef,
                                side: annotationSelection.side,
                                startLine: annotationSelection.start,
                                endLine: annotationSelection.end,
                                patchSha256,
                              },
                            }}
                            onCancel={() => setAnnotationSelection(null)}
                            onSubmitted={(submission) => {
                              const draft = {
                                quotedText: annotationSelection.quotedText,
                                target: {
                                  kind: 'diff' as const,
                                  path: diffContext!.workspacePath!,
                                  comparisonRef,
                                  side: annotationSelection.side,
                                  startLine: annotationSelection.start,
                                  endLine: annotationSelection.end,
                                  patchSha256,
                                },
                              };
                              setAnnotationHighlights((current) => retainAnnotationReference(current, {
                                ...annotationSelection,
                                reference: submission.reference,
                                comment: submission.comment,
                                draft,
                                present: true,
                              }));
                              setAnnotationSelection(null);
                            }}
                          />
                        ),
                      }]
                    : []),
                ]
              : undefined}
          />
        )}
      </div>
      <div data-git-diff-footer className="flex min-h-10 shrink-0 items-center gap-1 border-t border-border/70 px-2 py-1">
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {diffContext?.fileAction && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={fileMutation.isPending || !runtimeUrl}
              onClick={() => fileMutation.mutate({ file: selectedFile, action: diffContext.fileAction! })}
            >
              {diffContext.fileAction === 'stage' ? <PlusIcon size="1em" /> : <MinusIcon size="1em" />}
              {t(diffContext.fileAction === 'stage' ? 'git_ui_stage_file' : 'git_ui_unstage_file')}
            </Button>
          )}
          {diffContext?.canRevert && (
            <Button type="button" variant="ghost" size="xs" disabled={fileMutation.isPending || !runtimeUrl} onClick={() => void handleRevert()}>
              <Undo2Icon size="1em" />{t('git_ui_revert_file')}
            </Button>
          )}
          {canAnnotateFile && (
            <AnnotationAction
              paneId={paneId}
              prepareDraft={async () => {
                const path = diffContext!.workspacePath!;
                const preview = await getElectronAPI().fsPreviewFile({
                  scope: { kind: 'workspace', workspaceId },
                  path,
                });
                if ((preview.kind !== 'text' && preview.kind !== 'markdown') ||
                    preview.truncated || typeof preview.content !== 'string') {
                  throw new Error(t('git_ui_file_annotation_unavailable'));
                }
                if (preview.content.length > 262_144) {
                  throw new Error(t('git_ui_file_annotation_too_large'));
                }
                return {
                  quotedText: preview.content,
                  target: {
                    kind: 'file' as const,
                    path,
                    revision: `sha256:${await sha256Text(preview.content)}`,
                  },
                };
              }}
            >
              <Button type="button" variant="ghost" size="xs">
                <MessageSquarePlus />{t('git_ui_annotate_file')}
              </Button>
            </AnnotationAction>
          )}
          {!canAnnotateFile && (
            <Button type="button" variant="ghost" size="xs" disabled title={t('git_ui_file_annotation_unavailable')}>
              <MessageSquarePlus />{t('git_ui_annotate_file')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
