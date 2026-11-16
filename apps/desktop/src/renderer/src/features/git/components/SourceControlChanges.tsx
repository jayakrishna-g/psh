import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronRightIcon,
  FolderIcon,
  ListIcon,
  ListTreeIcon,
  MinusIcon,
  PlusIcon,
  Undo2Icon,
} from "lucide-react";
import { FileTypeIcon } from "@/features/files/components/FileTypeIcon";
import { Button } from "@/ui/button";
import type { GitFile } from "@shared/git-types";
import { settleSync } from "@/lib/settle";

type Props = {
  files: GitFile[];
  busy: boolean;
  onOpen: (file: GitFile, area: "staged" | "unstaged") => void;
  onStage: (files: GitFile[]) => void;
  onUnstage: (files: GitFile[]) => void;
  onDiscard: (files: GitFile[]) => void;
};

type ChangeTree = { folders: Map<string, ChangeTree>; files: GitFile[] };
function changeTree(files: GitFile[]): ChangeTree {
  const root: ChangeTree = { folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.folders.has(part))
        node.folders.set(part, { folders: new Map(), files: [] });
      node = node.folders.get(part)!;
    }
    node.files.push(file);
  }
  return root;
}
function ChangeFolders({
  node,
  depth = 0,
  row,
}: {
  node: ChangeTree;
  depth?: number;
  row: (file: GitFile, depth: number) => React.ReactNode;
}) {
  return (
    <>
      {[...node.folders]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, child]) => (
          <details
            open
            key={name}
            className="[&[open]>summary>svg:first-child]:rotate-90"
          >
            <summary
              className="flex cursor-pointer list-none items-center gap-1.5 select-none py-1 text-xs text-muted-foreground hover:bg-hover focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
              style={{ paddingLeft: 20 + Math.min(depth, 6) * 12 }}
            >
              <ChevronRightIcon aria-hidden className="size-3 shrink-0" />
              <FolderIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="truncate" title={name}>
                {name}
              </span>
            </summary>
            <ChangeFolders node={child} depth={depth + 1} row={row} />
          </details>
        ))}
      {[...node.files]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((file) => row(file, depth))}
    </>
  );
}
function statusAppearance(file: GitFile) {
  if (file.conflicted)
    return { color: "git-status-deleted", label: "git_conflict", badge: "!" };
  switch (file.status) {
    case "?":
    case "U":
      return { color: "git-status-added", label: "untracked", badge: "U" };
    case "A":
      return { color: "git-status-added", label: "added", badge: "A" };
    case "D":
      return { color: "git-status-deleted", label: "deleted", badge: "D" };
    case "R":
      return { color: "git-status-renamed", label: "renamed", badge: "R" };
    default:
      return {
        color: "git-status-modified",
        label: "modified",
        badge: file.status,
      };
  }
}

/** Independent disclosures keep the index and working tree visible together. */
export function SourceControlChanges({
  files,
  busy,
  onOpen,
  onStage,
  onUnstage,
  onDiscard,
}: Props) {
  const { t } = useTranslation("chat");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [view, setView] = useState<"list" | "tree">(() => {
    const settled = settleSync(() => {
      return localStorage.getItem("git-changes-view") === "tree"
        ? "tree"
        : "list";
    });
    return settled.ok ? settled.value : "list";
  });
  const groups = [
    {
      title: t("git_merge_changes"),
      area: "unstaged" as const,
      files: files.filter((file) => file.conflicted),
      conflict: true,
    },
    {
      title: t("staged_changes"),
      area: "staged" as const,
      files: files.filter((file) => file.staged && !file.conflicted),
    },
    {
      title: t("changes"),
      area: "unstaged" as const,
      files: files.filter((file) => file.unstaged && !file.conflicted),
    },
  ];
  return (
    <div
      className={`flex min-h-0 min-w-0 flex-col overflow-hidden ${files.length && groups.some((group) => !collapsed.has(group.title) && group.files.length) ? "flex-[0_1_auto]" : "shrink-0"}`}
    >
      <div className="flex shrink-0 items-center justify-between border-t border-border/60 px-3 py-1">
        <span className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("git_changed_files")}
        </span>
        <div
          className="flex gap-0.5"
          role="group"
          aria-label={t("git_changes_view")}
        >
          {(["list", "tree"] as const).map((mode) => (
            <Button
              key={mode}
              variant="ghost"
              size="icon"
              className={`size-6 ${view === mode ? "state-selected text-foreground" : "text-muted-foreground"}`}
              aria-label={t(
                mode === "list" ? "git_view_list" : "git_view_tree",
              )}
              title={t(mode === "list" ? "git_view_list" : "git_view_tree")}
              aria-pressed={view === mode}
              onClick={() => {
                setView(mode);
                try {
                  localStorage.setItem("git-changes-view", mode);
                } catch {
                  /* Optional view preference. */
                }
              }}
            >
              {mode === "list" ? (
                <ListIcon className="size-3.5" />
              ) : (
                <ListTreeIcon className="size-3.5" />
              )}
            </Button>
          ))}
        </div>
      </div>
      {groups
        .filter(
          (group) =>
            group.files.length > 0 ||
            (!group.conflict && group.area === "unstaged"),
        )
        .map((group) => {
          const row = (file: GitFile, depth = 0) => {
            const appearance = statusAppearance(file);
            return (
              <div
                key={file.path}
                className="group/file relative flex min-w-0 items-center gap-1 py-0.5 pr-2 hover:bg-hover"
                style={{ paddingLeft: 20 + Math.min(depth, 6) * 12 }}
              >
                <button
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded py-1 text-left text-xs focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring group-hover/file:pr-14 group-focus-within/file:pr-14"
                  aria-label={t(
                    group.area === "staged"
                      ? "git_open_staged_diff"
                      : "git_open_unstaged_diff",
                    { path: file.path },
                  )}
                  title={file.path}
                  onClick={() => onOpen(file, group.area)}
                >
                  <FileTypeIcon
                    path={file.path}
                    className="text-muted-foreground"
                  />
                  <span className="truncate">
                    {file.path.split("/").at(-1)}
                  </span>
                  <span className="min-w-0 truncate text-muted-foreground">
                    {view === "list" && file.path.includes("/")
                      ? file.path.slice(0, file.path.lastIndexOf("/"))
                      : ""}
                  </span>
                </button>
                <div className="pointer-events-none absolute right-7 top-1/2 z-10 flex -translate-y-1/2 gap-0.5 opacity-0 group-hover/file:pointer-events-auto group-hover/file:opacity-100 group-focus-within/file:pointer-events-auto group-focus-within/file:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                  {group.area === "unstaged" && !group.conflict && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-6 shrink-0 hover:bg-transparent"
                      disabled={busy}
                      title={t("git_discard_file_changes", { path: file.path })}
                      aria-label={t("git_discard_file_changes", {
                        path: file.path,
                      })}
                      onClick={() => onDiscard([file])}
                    >
                      <Undo2Icon className="size-3" />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6 shrink-0 hover:bg-transparent"
                    disabled={busy}
                    title={t(
                      group.area === "staged"
                        ? "git_unstage_path"
                        : "git_stage_path",
                      { path: file.path },
                    )}
                    aria-label={t(
                      group.area === "staged"
                        ? "git_unstage_path"
                        : "git_stage_path",
                      { path: file.path },
                    )}
                    onClick={() =>
                      group.area === "staged"
                        ? onUnstage([file])
                        : onStage([file])
                    }
                  >
                    {group.area === "staged" ? (
                      <MinusIcon className="size-3" />
                    ) : (
                      <PlusIcon className="size-3" />
                    )}
                  </Button>
                </div>
                <span
                  title={t(appearance.label)}
                  aria-label={t(appearance.label)}
                  className={`w-3 shrink-0 text-center text-2xs font-medium ${appearance.color}`}
                >
                  {appearance.badge}
                </span>
              </div>
            );
          };
          return (
            <section
              key={group.title}
              className={`group/section relative flex min-h-9 flex-col border-t border-border/60 ${collapsed.has(group.title) ? "shrink-0" : "flex-[0_1_auto]"}`}
            >
              <button
                type="button"
                aria-expanded={!collapsed.has(group.title)}
                onClick={() =>
                  setCollapsed((current) => {
                    const next = new Set(current);
                    if (!next.delete(group.title)) next.add(group.title);
                    return next;
                  })
                }
                className="flex w-full shrink-0 cursor-pointer items-center gap-1.5 select-none bg-muted/20 py-2 pl-3 pr-16 text-left text-xs font-medium focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
              >
                <ChevronRightIcon
                  aria-hidden
                  className={`size-3 shrink-0 text-muted-foreground ${collapsed.has(group.title) ? "" : "rotate-90"}`}
                />
                {group.title}
                <span className="ml-0.5 rounded bg-muted px-1.5 text-xs tabular-nums text-muted-foreground">
                  {group.files.length}
                </span>
              </button>
              {group.files.length > 0 && (
                <div className="absolute right-2 top-1 flex gap-0.5">
                  {group.area === "unstaged" && !group.conflict && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-6"
                      disabled={busy}
                      title={t("git_discard_unstaged_all")}
                      aria-label={t("git_discard_unstaged_all")}
                      onClick={() => onDiscard(group.files)}
                    >
                      <Undo2Icon className="size-3.5" />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    disabled={busy}
                    title={
                      group.area === "staged"
                        ? t("git_unstage_all_changes")
                        : t("git_stage_all_changes")
                    }
                    aria-label={
                      group.area === "staged"
                        ? t("git_unstage_all_changes")
                        : t("git_stage_all_changes")
                    }
                    onClick={() =>
                      group.area === "staged"
                        ? onUnstage(group.files)
                        : onStage(group.files)
                    }
                  >
                    {group.area === "staged" ? (
                      <MinusIcon className="size-3.5" />
                    ) : (
                      <PlusIcon className="size-3.5" />
                    )}
                  </Button>
                </div>
              )}
              {!collapsed.has(group.title) && (
                <div
                  data-change-scroll
                  className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain"
                >
                  {group.files.length === 0 ? (
                    <p className="px-5 pb-2 text-xs text-muted-foreground">
                      {group.area === "staged"
                        ? t("no_staged_changes")
                        : t("git_working_tree_clean")}
                    </p>
                  ) : view === "tree" ? (
                    <ChangeFolders node={changeTree(group.files)} row={row} />
                  ) : (
                    group.files.map((file) => row(file))
                  )}
                </div>
              )}
            </section>
          );
        })}
    </div>
  );
}
