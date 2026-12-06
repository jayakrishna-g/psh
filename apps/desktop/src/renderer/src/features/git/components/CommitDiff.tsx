import { useTranslation } from "react-i18next";
import { Columns2Icon, Rows2Icon, WrapTextIcon } from "lucide-react";
import { Button } from "@/ui/button";
import { lazy, Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  RuntimeGitClient,
  type GitGraphCommit,
} from "cairnly-runtime-bindings/git";
const CommitDiffViewer = lazy(() =>
  import("./PierreDiffViewer").then((module) => ({
    default: module.PierreDiffViewer,
  })),
);

export function CommitDiff({
  client,
  commit,
  path,
}: {
  client: RuntimeGitClient;
  commit: GitGraphCommit;
  path?: string;
}) {
  const { t } = useTranslation("chat");
  const [split, setSplit] = useState(false);
  const [wrap, setWrap] = useState(true);
  const patch = useQuery({
    queryKey: [
      "commit-diff",
      client.runtimeUrl,
      client.workspaceId,
      client.repositoryPath,
      commit.hash,
      path,
    ],
    queryFn: () => client.commitPatch(commit.hash, path),
    staleTime: Infinity,
  });
  return (
    <div className="flex h-full min-h-0 flex-col" data-commit-diff-workbench>
      <div className="workbench-content-header">
        <div className="min-w-0 flex-1 py-1">
          <p className="truncate text-xs font-medium" title={commit.message}>
            {path ?? commit.message}
          </p>
          <p
            className="truncate text-xs text-muted-foreground"
            title={`${commit.hash} · ${commit.author}`}
          >
            {commit.hash.slice(0, 8)} · {commit.author}
            {commit.parents.length > 1 ? ` · ${t("git_ui_first_parent")}` : ""}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-xs"
          title={t("side_by_side")}
          aria-label={t("side_by_side")}
          aria-pressed={split}
          onClick={() => setSplit((value) => !value)}
        >
          {split ? <Columns2Icon size="1em" aria-hidden /> : <Rows2Icon size="1em" aria-hidden />}
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          title={t("toggle_word_wrap")}
          aria-label={t("toggle_word_wrap")}
          aria-pressed={wrap}
          onClick={() => setWrap((value) => !value)}
        >
          <WrapTextIcon size="1em" aria-hidden />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {patch.isPending ? (
          <p className="p-3 text-xs text-muted-foreground">
            {t("git_ui_loading_commit_diff")}
          </p>
        ) : patch.error ? (
          <div className="space-y-2 p-3">
            <p role="alert" className="text-xs text-destructive">
              {patch.error.message}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={patch.isFetching}
              onClick={() => void patch.refetch()}
            >
              {t("retry_save")}
            </Button>
          </div>
        ) : patch.data?.tooLarge ? (
          <p className="p-3 text-xs text-muted-foreground">
            {t("git_ui_this_commit_is_too_large_to_preview")}
          </p>
        ) : !patch.data?.patch ? (
          <p className="p-3 text-xs text-muted-foreground">
            {t("git_ui_this_commit_has_no_file_changes")}
          </p>
        ) : (
          <Suspense
            fallback={
              <p className="p-3 text-xs text-muted-foreground">
                {t("git_ui_rendering_diff")}
              </p>
            }
          >
            <CommitDiffViewer
              patch={patch.data.patch}
              mode="multi"
              collapsibleFiles={!path}
              cacheScope={`${client.workspaceId}:${client.repositoryPath}:${commit.hash}:${path ?? "all"}`}
              options={{
                layout: split ? "split" : "unified",
                wrap,
                lineDiffType: "word",
                expandUnchanged: false,
              }}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
}
