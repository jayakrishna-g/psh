import { setAppearanceMode } from "../../../src/renderer/src/lib/theme/store";
import type { Mode } from "../../../src/renderer/src/lib/themes";
import { FILE_TYPE_ICON_SPRITE } from "../../../src/renderer/src/features/files/components/FileTypeIcon";
import { CommitDiff } from "../../../src/renderer/src/features/git/components/CommitDiff";
import {
  RuntimeGitClient,
  type GitGraphCommit,
} from "cairnly-runtime-bindings/git";
import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import chat from "../../../../../packages/localization/renderer/en/chat.json";
import { GitSourceControlPanel } from "../../../src/renderer/src/features/git/components/GitSourceControlPanel";
import { useDockviewPanelVisible } from "../../../src/renderer/src/chat-dock/conversation-visibility";
import "../../../src/renderer/src/globals.css";

void i18next
  .use(initReactI18next)
  .init({ lng: "en", initImmediate: false, interpolation: { escapeValue: false }, resources: { en: { chat } } });
const calls: Array<{
  repository: string | null;
  operation: string;
  body: unknown;
}> = [];
const opened: unknown[] = [];
const discovery: string[] = [];
const commitDiffs: unknown[] = [];
const states: Record<string, { staged: boolean; unstaged: boolean }> = {
  frontend: { staged: true, unstaged: true },
  backend: { staged: false, unstaged: true },
};
let unavailable = false;
let manyFiles = false;
let hideBackend = false;
const graphReads: string[] = [];
const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
});
Object.assign(window, {
  sourceControlTest: {
    setTheme: (mode: Mode) => { setAppearanceMode(mode); },
    calls,
    graphReads,
    hideBackend: () => { hideBackend = true; void queryClient.invalidateQueries(); },
    opened,
    discovery,
    commitDiffs,
    setManyFiles: (value: boolean) => { manyFiles = value; void queryClient.invalidateQueries(); },
    failGit: () => {
      unavailable = true;
      void queryClient.invalidateQueries();
    },
  },
});
window.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const repository = url.searchParams.get("repositoryPath");
  const operation = url.pathname.split("/").at(-1)!;
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  if (unavailable && operation === "repositories")
    return json({ repositories: [], truncated: false, errors: [], gitAvailable: false });
  if (unavailable)
    return json(
      {
        detail:
          "Git is unavailable on the Runtime host. Install Git and make it available on PATH, then retry.",
      },
      503,
    );
  if (operation === "graph") graphReads.push(repository!);
  if (operation === "repositories") discovery.push(url.search);
  if (operation === "repositories")
    return json({
      repositories: Object.keys(states).filter(path => !hideBackend || path !== "backend").map((path) => ({
        path,
        name: path,
        root: `/fixture/${path}`,
        branch: "main",
        detached: false,
        repositoryId: path,
      })),
      errors: [],
      truncated: false,
      gitAvailable: true,
    });
  const state = states[repository!];
  if (!state) throw new Error(`Unscoped repository request: ${request.url}`);
  if (request.method === "POST") {
    const body = await request.json();
    calls.push({ repository, operation, body });
    if (operation === "stage") {
      state.staged = true;
      state.unstaged = false;
    } else if (operation === "unstage") {
      state.staged = false;
      state.unstaged = true;
    } else if (operation === "commit") {
      state.staged = false;
      return json({ commitSha: "committed" });
    } else if (operation === "ship") {
      // Recorded only: the index stays as it is for the commit that follows.
      return json({ action: body.action, steps: [], pushed: true, mergeRequestUrl: "https://gitlab.test/mr/1" });
    } else throw new Error(`Unexpected mutation: ${operation}`);
    return new Response(null, { status: 204 });
  }
  if (url.pathname.endsWith("/gitlab/status"))
    return json({ installed: true, authenticated: true, detail: null });
  if (operation === "status")
    return json({
      is_repo: true,
      branch: "main",
      ahead: 0,
      behind: 0,
      hasUpstream: false,
      files:
        state.staged || state.unstaged
          ? [
              { path: "README.md", status: "M", ...state },
              ...(manyFiles ? Array.from({ length: 100 }, (_, i) => ({ path: `src/file${i}.ts`, status: "M", staged: true, unstaged: true })) : []),
              ...(repository === "frontend"
                ? [
                    {
                      path: "src/app.ts",
                      status: "A",
                      staged: false,
                      unstaged: true,
                    },
                  ]
                : []),
            ]
          : [],
    });
  if (operation === "branches")
    return json({ current: "main", branches: ["main", "feature"] });
  if (operation === "commit-files") return json([{ path: "README.md", status: "M" }]);
  if (operation === "commit-patch") {
    commitDiffs.push({ repository, commit: url.searchParams.get("commit"), path: url.searchParams.get("path") });
    return json({
      patch:
        "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n",
      sizeBytes: 100,
      tooLarge: false,
      fileCount: 1,
    });
  }
  if (operation === "graph")
    return json({
      hasMore: false,
      commits: [
        ...(url.searchParams.get("scope") === "all"
          ? [
              {
                hash: "unrelated",
                parents: ["base"],
                message: "Unrelated branch work",
                author: "Test",
                date: "2026-09-20T00:00:00Z",
                refs: ["other"],
                isHead: false,
              },
            ]
          : []),
        {
          hash: `${repository}-merge`,
          parents: ["main", "feature"],
          message: "Merge feature",
          author: "Test",
          date: "2026-09-19T00:00:00Z",
          refs: ["main"],
          isHead: true,
        },
        {
          hash: "main",
          parents: ["base"],
          message: "Main change",
          author: "Test",
          date: "2026-09-18T00:00:00Z",
          refs: [],
          isHead: false,
        },
        {
          hash: "feature",
          parents: ["base"],
          message: "Feature change",
          author: "Test",
          date: "2026-09-17T00:00:00Z",
          refs: ["feature"],
          isHead: false,
        },
        { hash: "base", parents: [], message: "Initial commit", author: "Test", date: "2026-09-16T00:00:00Z", refs: [], isHead: false },
        {
          hash: "base",
          parents: [],
          message: "Initial commit",
          author: "Test",
          date: "2026-09-16T00:00:00Z",
          refs: [],
          isHead: false,
        },
      ],
    });
  throw new Error(`Unexpected query: ${operation}`);
};
const visibilityListeners = new Set<(event: { isVisible: boolean }) => void>();
const panelApi = {
  isVisible: false,
  onDidVisibilityChange: (
    listener: (event: { isVisible: boolean }) => void,
  ) => {
    visibilityListeners.add(listener);
    return {
      dispose: () => {
        visibilityListeners.delete(listener);
      },
    };
  },
};
function Sidebar() {
  const visible = useDockviewPanelVisible(panelApi);
  const [commit, setCommit] = React.useState<{
    commit: GitGraphCommit;
    repositoryPath: string;
    path?: string;
  } | null>(null);
  return (
    <>
      {" "}
      <div aria-hidden className="absolute size-0 overflow-hidden" dangerouslySetInnerHTML={{ __html: FILE_TYPE_ICON_SPRITE }} />
      <GitSourceControlPanel
        workspaceId="fixture"
        isFocused={visible}
        onOpenDiff={(file) => opened.push(file)}
        onOpenCommitDiff={(commit, repositoryPath, path) =>
          setCommit({ commit, repositoryPath, path })
        }
      />
      {commit && (
        <div style={{ height: 400 }}>
          <button
            aria-label="Close commit diff"
            onClick={() => setCommit(null)}
          >
            Close diff
          </button>
          <CommitDiff
            client={
              new RuntimeGitClient(
                "http://fixture.test",
                "fixture",
                commit.repositoryPath,
              )
            }
            commit={commit.commit}
            path={commit.path}
          />
        </div>
      )}{" "}
    </>
  );
}
function Dock() {
  // Dockview reveals a newly mounted panel during layout, before passive
  // visibility subscriptions attach. The sidebar must read the latest snapshot.
  React.useLayoutEffect(() => {
    panelApi.isVisible = true;
    visibilityListeners.forEach((listener) => listener({ isVisible: true }));
  }, []);
  return <Sidebar />;
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <Dock />
  </QueryClientProvider>,
);
