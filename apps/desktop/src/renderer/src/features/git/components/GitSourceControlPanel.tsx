import { GitBranch, ArrowDownIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, EllipsisIcon, FileDiffIcon, FolderGit2Icon, GitPullRequestArrowIcon, LoaderIcon, PlusIcon, RotateCwIcon } from "lucide-react";
import { desktopStreamManager } from "@/lib/desktop-stream-manager";
import { subscribeGitChanges } from "../state/git-live";
import { useTranslation } from "react-i18next";
import { FileTypeIcon } from "@/features/files/components/FileTypeIcon";
import React, { useEffect, useMemo, useState } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { RuntimeGitClient } from "cairnly-runtime-bindings/git";
import type { GitFile, GitGraphCommit, GitShipAction } from "cairnly-runtime-bindings/git";
import { useRuntimeUrlForWorkspace } from "@/providers/host-state-provider";
import { useConversationVisible } from "@/chat-dock/conversation-visibility";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from "@/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/ui/dialog";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
} from "@/ui/command";
import { useConfirmDialog } from "@/ui/confirm-dialog";
import { notify } from "@/features/notifications/notification-toast";
import { invalidateGitWorkspace } from "../state/git-queries";
import { describeCheckoutFailure } from "../lib/checkout-feedback";
import { resolveGitShipMenu } from "../lib/git-smart-actions";
import { getElectronAPI } from "@/lib/rpc";
import { layoutGitGraph, type GraphRow } from "../lib/graph-layout";
import {
  RepositoryDiscoverySettings,
  readDiscovery,
} from "./RepositoryDiscoverySettings";
import { SourceControlChanges } from "./SourceControlChanges";

type Props = {
  workspaceId: string;
  paneId?: string;
  isFocused?: boolean;
  /** Called when the reader picks a changed file; the panel never opens a diff on its own. */
  onOpenDiff: (file: GitFile) => void;
  onOpenCommitDiff: (
    commit: GitGraphCommit,
    repositoryPath: string,
    path?: string,
  ) => void;
};
function GitSelect({
  label,
  value,
  options,
  disabled,
  onChange,
  className = "",
  searchable = false,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  disabled?: boolean;
  onChange: (value: string) => void;
  className?: string;
  searchable?: boolean;
}) {
  const { t } = useTranslation("chat");
  const [open, setOpen] = useState(false);
  if (searchable)
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="ghost"
              disabled={disabled}
              aria-label={label}
              className={`h-7 min-w-0 justify-between gap-2 px-1 text-xs font-normal ${className}`}
            />
          }
        >
          <span className="truncate">
            {options.find((option) => option.value === value)?.label ?? label}
          </span>
          <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-72 max-w-[calc(100vw-2rem)] p-0"
        >
          <Command>
            <CommandInput
              aria-label={t("git_ui_search_branches")}
              placeholder={t("git_ui_search_branches_prompt")}
              className="h-9 text-xs"
            />
            <CommandList className="max-h-64">
              <CommandEmpty className="px-3 py-4 text-xs text-muted-foreground">
                {t("git_ui_no_branches_found")}
              </CommandEmpty>
              <CommandGroup>
                {options.map((option) => (
                  <CommandItem
                    key={option.value}
                    value={option.value}
                    className="text-xs"
                    onSelect={() => {
                      setOpen(false);
                      onChange(option.value);
                    }}
                  >
                    <CheckIcon
                      className={`size-3.5 shrink-0 ${option.value === value ? "opacity-100" : "opacity-0"}`}
                    />
                    <span className="truncate">{option.label}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            disabled={disabled}
            aria-label={label}
            className={`h-7 min-w-0 justify-between gap-2 px-1 text-xs font-normal ${className}`}
          />
        }
      >
        <span className="truncate">
          {options.find((option) => option.value === value)?.label ?? label}
        </span>
        <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-72 max-w-sm overflow-y-auto"
      >
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
              className="text-xs"
            >
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const colors = ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "info"];
const color = (index: number) => `var(--${colors[index % colors.length]})`;

function GraphMark({ row, width }: { row: GraphRow; width: number }) {
  const x = (column: number) => 9 + column * 12;
  return (
    <svg
      aria-hidden="true"
      width={width * 12 + 6}
      height="30"
      className="shrink-0"
    >
      {row.edges.map((edge, index) => {
        const top = edge.fromNode ? 15 : 0;
        const bottom = edge.toNode ? 15 : 30;
        return (
          <path
            key={index}
            d={`M ${x(edge.from)} ${top} C ${x(edge.from)} ${(top + bottom) / 2}, ${x(edge.to)} ${(top + bottom) / 2}, ${x(edge.to)} ${bottom}`}
            fill="none"
            stroke={color(edge.color)}
            strokeWidth="1.5"
          />
        );
      })}
      <circle cx={x(row.column)} cy="15" r="3.5" fill={color(row.color)} />
    </svg>
  );
}

function CommitFiles({
  client,
  commit,
  row,
  width,
  onSelect,
}: {
  client: RuntimeGitClient;
  commit: GitGraphCommit;
  row: GraphRow;
  width: number;
  onSelect: (commit: GitGraphCommit, path?: string) => void;
}) {
  const { t } = useTranslation("chat");
  const files = useQuery({
    queryKey: [
      "commit-files",
      client.runtimeUrl,
      client.workspaceId,
      client.repositoryPath,
      commit.hash,
    ],
    queryFn: () => client.commitFiles(commit.hash),
    staleTime: Infinity,
  });
  return (
    <div className="relative" data-commit-files>
      <svg
        aria-hidden
        className="pointer-events-none absolute left-2 top-0 h-full"
        width={width * 12 + 6}
      >
        {row.edges
          .filter((edge) => !edge.toNode)
          .map((edge, i) => (
            <line
              key={i}
              x1={9 + edge.to * 12}
              x2={9 + edge.to * 12}
              y1="0"
              y2="100%"
              stroke={color(edge.color)}
              strokeWidth="1.5"
            />
          ))}
      </svg>
      {files.isPending ? (
        <p
          className="py-2 text-xs text-muted-foreground"
          style={{ paddingLeft: width * 12 + 18 }}
        >
          {t("git_ui_loading_changes")}
        </p>
      ) : files.error ? (
        <div className="py-2 text-xs" style={{ paddingLeft: width * 12 + 18 }}>
          <p role="alert">{files.error.message}</p>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void files.refetch()}
          >
            {t("retry_save")}
          </Button>
        </div>
      ) : files.data?.length ? (
        files.data.map((file) => (
          <button
            key={file.path}
            className="flex h-7 w-full min-w-0 items-center gap-1.5 pr-3 text-left text-xs hover:bg-hover focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
            style={{ paddingLeft: width * 12 + 18 }}
            title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
            aria-label={t("git_open_commit_file", { path: file.path })}
            onClick={() => onSelect(commit, file.path)}
          >
            <FileTypeIcon path={file.path} className="text-muted-foreground" />
            <span className="truncate">{file.path.split("/").at(-1)}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {file.path.includes("/")
                ? file.path.slice(0, file.path.lastIndexOf("/"))
                : ""}
            </span>
            <span
              className={`w-3 shrink-0 text-center text-2xs ${file.status === "A" ? "git-status-added" : file.status === "D" ? "git-status-deleted" : file.status === "R" ? "git-status-renamed" : "git-status-modified"}`}
            >
              {file.status}
            </span>
          </button>
        ))
      ) : (
        <p
          className="py-2 text-xs text-muted-foreground"
          style={{ paddingLeft: width * 12 + 18 }}
        >
          {t("git_ui_this_commit_has_no_file_changes")}
        </p>
      )}
    </div>
  );
}

function CommitGraph({
  commits,
  client,
  onSelect,
}: {
  commits: GitGraphCommit[];
  client: RuntimeGitClient;
  onSelect: (commit: GitGraphCommit, path?: string) => void;
}) {
  const { t } = useTranslation("chat");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const rows = useMemo(() => layoutGitGraph(commits), [commits]);
  const width = Math.max(1, ...rows.map((row) => row.width));
  return (
    <div className="overflow-x-auto">
      <ol
        aria-label={t("git_ui_commit_graph")}
        style={{ minWidth: width * 12 + 180 }}
      >
        {commits.map((commit, index) => (
          <li key={commit.hash}>
            <div className="group/commit relative flex items-center pr-2 hover:bg-hover">
              <button
                className="flex h-[30px] min-w-0 flex-1 items-center gap-1 pl-2 text-left text-xs focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring group-hover/commit:pr-7 group-focus-within/commit:pr-7"
                aria-expanded={expanded.has(commit.hash)}
                onClick={() =>
                  setExpanded((current) => {
                    const next = new Set(current);
                    if (!next.delete(commit.hash)) next.add(commit.hash);
                    return next;
                  })
                }
                title={`${commit.message}\n${commit.author} · ${commit.hash}`}
              >
                <GraphMark row={rows[index]!} width={width} />
                <span className="min-w-0 flex-1 truncate">
                  {commit.message}
                </span>
                {(commit.isHead || commit.refs.length > 0) && (
                  <span
                    className="max-w-24 shrink-0 truncate rounded px-1"
                    style={{
                      color: color(rows[index]!.color),
                      backgroundColor: `color-mix(in srgb, ${color(rows[index]!.color)} 15%, transparent)`,
                    }}
                    title={commit.refs.join(", ")}
                  >
                    {commit.refs[0] ?? "HEAD"}
                  </span>
                )}
                <ChevronRightIcon
                  aria-hidden
                  className={`size-3 shrink-0 text-muted-foreground ${expanded.has(commit.hash) ? "rotate-90" : ""}`}
                />
              </button>
              <Button
                variant="ghost"
                size="icon"
                className="pointer-events-none absolute right-2 top-1/2 size-6 -translate-y-1/2 opacity-0 hover:bg-transparent group-hover/commit:pointer-events-auto group-hover/commit:opacity-100 group-focus-within/commit:pointer-events-auto group-focus-within/commit:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
                aria-label={t("git_open_commit_changes", {
                  commit: commit.message,
                })}
                title={t("git_open_commit_changes", { commit: commit.message })}
                onClick={() => onSelect(commit)}
              >
                <FileDiffIcon className="size-3.5" />
              </Button>
            </div>
            {expanded.has(commit.hash) && (
              <CommitFiles
                client={client}
                commit={commit}
                row={rows[index]!}
                width={width}
                onSelect={onSelect}
              />
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

function RepositoryPanel({
  client,
  active,
  onOpenDiff,
  onOpenCommitDiff,
}: {
  client: RuntimeGitClient;
  active: boolean;
  onOpenDiff: Props["onOpenDiff"];
  onOpenCommitDiff: Props["onOpenCommitDiff"];
}) {
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const key = [
    "source-control",
    client.runtimeUrl,
    client.workspaceId,
    client.repositoryPath,
  ];
  const [message, setMessage] = useState("");
  const [branchName, setBranchName] = useState("");
  const [branchDialogOpen, setBranchDialogOpen] = useState(false);
  const [graphOpen, setGraphOpen] = useState(true);
  const [graphScope, setGraphScope] = useState<"auto" | "all">("auto");
  const { confirm, confirmDialog } = useConfirmDialog();
  const status = useQuery({
    queryKey: [...key, "status"],
    queryFn: () => client.status(),
    enabled: active,
    refetchInterval: active ? 10000 : false,
  });
  const branches = useQuery({
    queryKey: [...key, "branches"],
    queryFn: () => client.branches(),
    enabled: active,
    staleTime: 30000,
  });
  const graph = useInfiniteQuery({
    queryKey: [...key, "graph", graphScope],
    queryFn: ({ pageParam }) => client.graph(100, pageParam, graphScope),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, offset) =>
      last.hasMore && offset < 10000 ? offset + 100 : undefined,
    enabled: active && graphOpen,
    staleTime: 30000,
  });
  const mutation = useMutation({
    mutationFn: ({
      operation,
    }: {
      operation: () => Promise<unknown>;
      scope: "all" | "index";
      operationKind?: "checkout";
    }) => operation(),
    onError: (error, variables) => {
      const feedback = variables.operationKind === "checkout"
        ? describeCheckoutFailure(error, t("git_ui_checkout_blocked_by_local_changes"))
        : { tone: "danger" as const, message: error instanceof Error ? error.message : String(error) };
      notify[feedback.tone](feedback.message);
    },
    onSettled: (_data, _error, { scope }) =>
      invalidateGitWorkspace(queryClient, client.workspaceId, scope),
  });
  const run = (
    operation: () => Promise<unknown>,
    scope: "all" | "index" = "all",
    operationKind?: "checkout",
  ) => mutation.mutate({ operation, scope, operationKind });
  // Only offered with a GitLab sign-in: the runtime opens the MR through it.
  const gitlab = useQuery({
    queryKey: [...key, "gitlab"],
    queryFn: () => client.gitlabStatus(),
    enabled: active && !!status.data,
    staleTime: 60000,
  });
  const files = status.data?.files ?? [];
  const staged = files.filter((file) => file.staged && !file.conflicted);
  const busy = mutation.isPending || !active;
  const conflicted = files.some((file) => file.conflicted);
  const canCommit = !busy && !!message.trim() && staged.length > 0 && !conflicted;
  // The guards resolveGitQuickAction applies: nothing that pushes runs on a
  // branch that is behind, diverged or detached.
  const shipMenu = resolveGitShipMenu(busy ? null : status.data, {
    canCommit,
    hasGitLab: !!gitlab.data?.authenticated,
  });
  // Commit (staged changes only, as the button does), push, and open a draft
  // MR, in one runtime call under the repository's lock. The MR carries no
  // title of its own: the runtime takes the commit message, or the branch
  // when nothing is committed.
  const ship = (action: GitShipAction, label: string) =>
    run(async () => {
      const committing = action !== "create_mr";
      const result = await client.ship({
        action,
        commitMessage: committing ? message.trim() : undefined,
        all: false,
        push: { setUpstream: !status.data?.hasUpstream },
        mergeRequest: { draft: true },
      });
      if (committing) setMessage("");
      const url = result.mergeRequestUrl;
      if (url) {
        notify.success(label, {
          description: url,
          action: { label: t("open"), onClick: () => void getElectronAPI().openExternalUrl(url) },
        });
        return;
      }
      const detail = [...result.steps].reverse().find((step) => step.status === "success" && step.detail)?.detail;
      notify.success(detail ?? label);
    });
  const commits = [
    ...new Map(
      (graph.data?.pages.flatMap((page) => page.commits) ?? []).map(
        (commit) => [commit.hash, commit],
      ),
    ).values(),
  ];
  const discard = async (selected: GitFile[]) => {
    if (
      !(await confirm({
        title: t("git_ui_discard_unstaged_changes"),
        description: t("git_discard_description", { count: selected.length }),
        confirmLabel: t("discard"),
        variant: "destructive",
      }))
    )
      return;
    run(
      () =>
        client.discard(
          selected.map((file) => ({ path: file.path, status: file.status })),
          "unstaged",
        ),
      "index",
    );
  };
  return (
    <>
      {confirmDialog}
      <Dialog open={branchDialogOpen} onOpenChange={setBranchDialogOpen}>
        <DialogContent className="w-[calc(100%-2rem)] max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("git_ui_create_branch")}</DialogTitle>
            <DialogDescription>
              {t(
                "git_ui_create_a_branch_from_the_current_commit_and_switch_to_it",
              )}
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              run(async () => {
                await client.createBranch(branchName.trim(), "HEAD", true);
                setBranchName("");
                setBranchDialogOpen(false);
              }, "all", "checkout");
            }}
          >
            <Input
              aria-label={t("git_ui_new_branch_name")}
              placeholder={t("git_ui_branch_name")}
              value={branchName}
              onChange={(event) => setBranchName(event.target.value)}
              disabled={busy}
            />
            <Button
              type="submit"
              className="w-full"
              disabled={busy || !branchName.trim()}
            >
              {t("git_ui_create_branch")}
            </Button>
          </form>
        </DialogContent>
      </Dialog>
      <div className="flex min-w-0 shrink-0 items-center gap-1 px-3 pb-2 pt-1">
        <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
        <GitSelect
          label={t("git_ui_current_branch")}
          searchable
          className="flex-1 text-muted-foreground"
          disabled={busy || !status.data}
          value={status.data?.branch ?? ""}
          options={[
            {
              value: status.data?.branch ?? "",
              label: status.data?.branch || t("git_ui_loading_branch"),
            },
            ...(branches.data?.branches ?? [])
              .filter((branch) => branch !== status.data?.branch)
              .map((branch) => ({ value: branch, label: branch })),
          ]}
          onChange={async (branch) => {
            if (branch === status.data?.branch) return;
            if (
              files.length &&
              !(await confirm({
                title: t("git_ui_switch_branch"),
                description: t(
                  "git_ui_local_edits_will_be_carried_over_when_possible_git_will_stop_if_switching_would_overwrite_them",
                ),
                confirmLabel: t("git_ui_switch_branch_prompt"),
              }))
            )
              return;
            run(() => client.checkout(branch), "all", "checkout");
          }}
        />

        <span
          className="shrink-0 text-xs tabular-nums text-muted-foreground"
          title={status.data?.upstream ?? t("git_ui_no_upstream")}
        >
          {status.data?.hasUpstream
            ? status.data.behind || status.data.ahead
              ? `↓${status.data.behind} ↑${status.data.ahead}`
              : t("git_ui_synced")
            : t("local")}
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                className="size-7 shrink-0 text-muted-foreground"
                aria-label={t("git_ui_repository_actions")}
                title={t("git_ui_repository_actions")}
                disabled={busy}
              />
            }
          >
            <EllipsisIcon className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              disabled={!status.data}
              onSelect={() => run(() => client.fetchRemote())}
            >
              <RotateCwIcon size="1em" />
              {t("git_ui_fetch")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!status.data?.hasUpstream || files.length > 0}
              onSelect={() => run(() => client.pull())}
            >
              <ArrowDownIcon size="1em" />
              {t("git_ui_pull_fast_forward")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!status.data || status.data.branch === "HEAD"}
              onSelect={() => run(() => client.push())}
            >
              <ArrowUpIcon size="1em" />
              {status.data?.hasUpstream
                ? t("git_action_push")
                : t("git_ui_publish_branch")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setBranchDialogOpen(true)}>
              <PlusIcon size="1em" />
              {t("git_ui_create_branch_prompt")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div
        data-commit-controls
        className="z-10 shrink-0 space-y-2 border-b border-border/60 bg-background px-3 pb-3 pt-2"
      >
        <Input
          aria-label={t("git_ui_commit_message")}
          placeholder={t("git_ui_commit_message_prompt")}
          className="h-8 bg-muted/20 text-xs shadow-none md:text-xs"
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          disabled={busy}
        />
        <div
          className="flex"
          title={
            conflicted
              ? t("git_ui_resolve_merge_conflicts_before_committing")
              : !staged.length
                ? t("git_ui_stage_changes_to_commit")
                : !message.trim()
                  ? t("git_ui_enter_a_commit_message")
                  : t("git_ui_commit_staged_changes")
          }
        >
          <Button
            className="h-7 min-w-0 flex-1 gap-1.5 rounded-e-none text-xs"
            disabled={!canCommit}
            onClick={() =>
              run(async () => {
                await client.commit({ message, all: false });
                setMessage("");
              })
            }
          >
            {mutation.isPending ? (
              <LoaderIcon className="size-3.5 animate-spin" />
            ) : (
              <CheckIcon className="size-3.5" />
            )}{" "}
            {t("git_ui_commit_staged_changes")}
            {staged.length ? ` · ${staged.length}` : ""}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="icon"
                  className="h-7 w-7 shrink-0 rounded-s-none border-s border-s-primary-foreground/20"
                  aria-label={t("git_ui_more_commit_actions")}
                  title={t("git_ui_more_commit_actions")}
                  disabled={busy || !status.data}
                />
              }
            >
              <ChevronDownIcon className="size-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {shipMenu.pushBlockedHint && (
                <p className="max-w-56 px-2 py-1.5 text-xs text-muted-foreground">
                  {shipMenu.pushBlockedHint}
                </p>
              )}
              <DropdownMenuItem
                disabled={!shipMenu.commitPush}
                onSelect={() => ship("commit_push", t("git_action_commit_push"))}
              >
                <ArrowUpIcon size="1em" />
                {t("git_action_commit_push")}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!shipMenu.commitPushMr}
                onSelect={() => ship("commit_push_mr", t("git_action_commit_push_mr"))}
              >
                <GitPullRequestArrowIcon size="1em" />
                {t("git_action_commit_push_mr")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!shipMenu.createMr}
                onSelect={() => ship("create_mr", t("git_action_push_create_mr"))}
              >
                <GitPullRequestArrowIcon size="1em" />
                {t("git_action_push_create_mr")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {status.error && (
        <p role="alert" className="px-3 pb-2 text-xs text-destructive">
          {status.error.message}
        </p>
      )}
      {status.isPending ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {t("git_ui_loading_changes")}
        </p>
      ) : (
        status.data && (
          <SourceControlChanges
            files={files}
            busy={busy || !!status.error}
            onOpen={(file, area) =>
              onOpenDiff({
                ...file,
                repositoryPath: client.repositoryPath,
                area,
              })
            }
            onStage={(selected) =>
              run(
                () => client.stage(selected.map((file) => file.path)),
                "index",
              )
            }
            onUnstage={(selected) =>
              run(
                () => client.unstage(selected.map((file) => file.path)),
                "index",
              )
            }
            onDiscard={(selected) => void discard(selected)}
          />
        )
      )}
      <section
        data-git-history
        className={`relative flex min-h-9 flex-col border-t border-border/60 ${graphOpen ? "flex-[1_0_30%]" : "shrink-0"}`}
      >
        <button
          type="button"
          aria-expanded={graphOpen}
          onClick={() => setGraphOpen((open) => !open)}
          className="flex w-full shrink-0 cursor-pointer items-center gap-1.5 select-none bg-muted/20 px-3 py-2 pr-24 text-left text-xs font-medium focus-visible:ring-1 focus-visible:ring-ring"
        >
          <ChevronRightIcon
            aria-hidden
            className={`size-3 shrink-0 text-muted-foreground ${graphOpen ? "rotate-90" : ""}`}
          />
          {t("git_ui_history")}
        </button>
        <div className="absolute right-3 top-1">
          <GitSelect
            label={t("git_ui_history_scope")}
            value={graphScope}
            options={[
              { value: "auto", label: t("auto_mode") },
              { value: "all", label: t("git_ui_all_branches") },
            ]}
            onChange={(value) => setGraphScope(value as "auto" | "all")}
          />
        </div>
        {graphOpen && (
          <div
            data-history-scroll
            className="min-h-0 flex-1 overflow-auto overscroll-contain"
          >
            {graph.error && (
              <p role="alert" className="px-3 py-2 text-xs text-destructive">
                {graph.error.message}
              </p>
            )}
            {graph.isPending ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                {t("git_ui_loading_history")}
              </p>
            ) : (
              graph.data &&
              (!commits.length ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  {t("git_ui_no_commits_yet")}
                </p>
              ) : (
                <CommitGraph
                  commits={commits}
                  client={client}
                  onSelect={(commit, path) =>
                    onOpenCommitDiff(commit, client.repositoryPath, path)
                  }
                />
              ))
            )}
            {graph.hasNextPage && (
              <Button
                variant="ghost"
                className="h-7 w-full text-xs"
                disabled={graph.isFetchingNextPage || !active}
                onClick={() => void graph.fetchNextPage()}
              >
                {graph.isFetchingNextPage
                  ? t("git_ui_loading")
                  : t("git_ui_load_more_commits")}
              </Button>
            )}
          </div>
        )}
      </section>
    </>
  );
}

function WorkspaceSourceControl({
  workspaceId,
  runtimeUrl,
  active,
  onOpenDiff,
  onOpenCommitDiff,
}: Props & { runtimeUrl: string; active: boolean }) {
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    return subscribeGitChanges(queryClient, workspaceId, runtimeUrl,
      listener => desktopStreamManager.watchWorkspaceFiles(workspaceId, runtimeUrl, listener));
  }, [queryClient, workspaceId, runtimeUrl, active]);
  const settingsKey = `git-discovery:${workspaceId}`;
  const [discovery, setDiscovery] = useState(() => {
    // Migrate the current tunnel generation once; future reconnects use the stable workspace ID.
    try {
      if (!localStorage.getItem(settingsKey)) {
        const previous = readDiscovery(
          `git-discovery:${runtimeUrl}:${workspaceId}`,
        );
        localStorage.setItem(settingsKey, JSON.stringify(previous));
      }
    } catch {
      /* Optional local preference storage. */
    }
    return readDiscovery(settingsKey);
  });
  const client = useMemo(
    () => new RuntimeGitClient(runtimeUrl, workspaceId),
    [runtimeUrl, workspaceId],
  );
  const query = useQuery({
    queryKey: [
      "source-control-repositories",
      runtimeUrl,
      workspaceId,
      discovery,
    ],
    queryFn: () => client.repositories(discovery),
    enabled: active,
    staleTime: 30000,
  });
  const repositories = query.data?.repositories ?? [];
  useEffect(() => {
    if (selected === null && repositories.length)
      setSelected(repositories[0]!.path);
  }, [selected, repositories]);
  const path =
    selected === null
      ? repositories[0]?.path
      : repositories.some((repo) => repo.path === selected)
        ? selected
        : undefined;
  const missingSelection =
    selected !== null && !path && !query.isPending && !query.error && query.data?.gitAvailable !== false;
  const scoped = useMemo(
    () => new RuntimeGitClient(runtimeUrl, workspaceId, path ?? "."),
    [runtimeUrl, workspaceId, path],
  );
  return (
    <div
      data-git-panel
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background"
    >
      <div className="z-20 flex h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-3">
        <FolderGit2Icon className="size-4 shrink-0 text-muted-foreground" />
        <GitSelect
          label={t("git_ui_repository")}
          className="flex-1 font-medium"
          value={path ?? selected ?? ""}
          disabled={!repositories.length}
          onChange={setSelected}
          options={
            repositories.length
              ? [
                  ...(missingSelection
                    ? [
                        {
                          value: selected!,
                          label: t("git_repository_unavailable", {
                            path: selected,
                          }),
                        },
                      ]
                    : []),
                  ...repositories.map((repo) => ({
                    value: repo.path,
                    label:
                      repo.name +
                      (repo.path === "." || repo.path === repo.name
                        ? ""
                        : ` · ${repo.path}`),
                  })),
                ]
              : [
                  {
                    value: "",
                    label: query.isPending
                      ? t("git_ui_finding_repositories")
                      : t("git_ui_no_repositories"),
                  },
                ]
          }
        />

        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label={t("git_ui_refresh_source_control")}
          title={t("git_ui_refresh_source_control")}
          disabled={!active || query.isFetching}
          onClick={() => {
            void query.refetch();
            void queryClient.invalidateQueries({
              queryKey: ["source-control", runtimeUrl, workspaceId],
            });
          }}
        >
          <RotateCwIcon
            className={`size-3.5 ${query.isFetching ? "animate-spin" : ""}`}
          />
        </Button>
        <RepositoryDiscoverySettings
          options={discovery}
          disabled={!active || query.isFetching}
          onApply={(options) => {
            try {
              localStorage.setItem(settingsKey, JSON.stringify(options));
            } catch {
              notify.danger(t("git_ui_discovery_settings_could_not_be_saved"));
            }
            if (JSON.stringify(options) === JSON.stringify(discovery))
              void query.refetch();
            else setDiscovery(options);
          }}
        />
      </div>
      {query.error && (
        <p role="alert" className="p-3 text-xs text-destructive">
          {query.error.message}
        </p>
      )}
      {query.data?.gitAvailable === false && (
        <p className="p-3 text-xs text-muted-foreground">
          {t("git_ui_git_unavailable")}
        </p>
      )}
      {query.data?.truncated && (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          {t(
            "git_ui_the_scan_limit_was_reached_reduce_the_scan_depth_or_add_specific_repository_paths_in_repository_discovery",
          )}
        </p>
      )}
      {query.data?.errors.map((error) => (
        <p key={error.path} className="px-3 py-1 text-xs text-destructive">
          {error.path}: {error.message}
        </p>
      ))}
      {missingSelection && (
        <p role="alert" className="p-3 text-xs text-muted-foreground">
          {t("git_repository_unavailable", { path: selected })}
        </p>
      )}
      {path ? (
        <RepositoryPanel
          key={`${runtimeUrl}:${workspaceId}:${path}`}
          client={scoped}
          active={active}
          onOpenDiff={onOpenDiff}
          onOpenCommitDiff={onOpenCommitDiff}
        />
      ) : (
        !query.isPending &&
        !query.error && query.data?.gitAvailable !== false && (
          <p className="p-3 text-xs text-muted-foreground">
            {t(
              "git_ui_open_a_git_repository_or_a_folder_containing_repositories_to_see_changes_and_history",
            )}
          </p>
        )
      )}
    </div>
  );
}

export function GitSourceControlPanel(props: Props) {
  const { t } = useTranslation("chat");
  const runtimeUrl = useRuntimeUrlForWorkspace(props.workspaceId);
  const visible = useConversationVisible();
  if (!runtimeUrl)
    return (
      <p className="p-3 text-xs text-muted-foreground">
        {t("git_ui_reconnect_to_the_workspace_to_use_source_control")}
      </p>
    );
  return (
    <WorkspaceSourceControl
      key={props.workspaceId}
      {...props}
      runtimeUrl={runtimeUrl}
      active={visible && (props.isFocused ?? true)}
    />
  );
}
