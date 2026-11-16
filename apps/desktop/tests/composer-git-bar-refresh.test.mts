import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: {} } });
const desktop = new URL('../', import.meta.url);
const hmrServer = createHttpServer();
const vite = await createServer({ configFile: false, root: fileURLToPath(desktop), server: { middlewareMode: true, hmr: { server: hmrServer } },
  resolve: { alias: { '@': fileURLToPath(new URL('src/renderer/src', desktop)), '@shared': fileURLToPath(new URL('src/shared', desktop)) } },
  plugins: [{ name: 'test-runtime-host', enforce: 'pre', resolveId(id) {
    if (id.endsWith('/providers/host-state-provider') || id.endsWith('/providers/host-state-provider.tsx')) return '\0test-host';
  }, load(id) { if (id === '\0test-host') return 'export const useRuntimeUrlForWorkspace = () => "http://runtime.test";'; } }],
});
const composerGitBar = await vite.ssrLoadModule('/src/renderer/src/features/chat/components/chat-shell/composer-git-bar.tsx');
const { ComposerGitBar } = composerGitBar;
const i18n = createInstance();
await i18n.init({ lng: 'en', resources: { en: { chat: JSON.parse(readFileSync(new URL('../../../packages/localization/renderer/en/chat.json', import.meta.url), 'utf8')) } } });

test('composer Git counts remain visible during a background status refetch', async () => {
  const cache = new QueryClient();
  const workspaceId = 'workspace';
  const key = ['git', workspaceId, 'status', 'http://runtime.test'];
  cache.setQueryData(key, {
    is_repo: true, branch: 'feature', ahead: 0, behind: 0,
    files: [{ path: 'app.ts', status: 'M', staged: false, unstaged: true }],
    diffStats: { additions: 4, deletions: 2 },
  });
  let finishFetch!: (value: unknown) => void;
  const fetching = cache.fetchQuery({ queryKey: key, queryFn: () => new Promise(resolve => { finishFetch = resolve; }) });
  const html = renderToStaticMarkup(React.createElement(QueryClientProvider, { client: cache },
    React.createElement(I18nextProvider, { i18n }, React.createElement(ComposerGitBar, { workspaceId }))));
  assert.match(html, /\+4/);
  assert.match(html, /-2/);
  assert.doesNotMatch(html, /animate-spin/);
  finishFetch(cache.getQueryData(key));
  await fetching;
  cache.clear();
});

function islandMarkup(props: Record<string, unknown>) {
  const cache = new QueryClient();
  const workspaceId = 'workspace';
  const runtimeUrl = 'http://runtime.test';
  cache.setQueryData(['git', workspaceId, 'status', runtimeUrl], {
    is_repo: true, branch: 'feat/runtime-spaces', upstream: 'origin/master', ahead: 0, behind: 0,
    files: [
      { path: 'a.ts', status: 'M', staged: false, unstaged: true },
      { path: 'b.ts', status: '?', staged: false, unstaged: true },
    ],
    diffStats: { additions: 12, deletions: 3 },
  });
  cache.setQueryData(['workspace-git-identities', runtimeUrl, [workspaceId]], {
    [workspaceId]: {
      workspaceId, workspaceRoot: '/repos/ai_tools.worktrees/runtime-spaces', runtimeUrl, worktree: null, error: null,
      identity: {
        repositoryId: 'repo', root: '/repos/ai_tools.worktrees/runtime-spaces', gitCommonDir: '/repos/ai_tools/.git',
        remotes: [{ name: 'origin', url: 'git@gitlab.test:acme/ai_tools.git', host: 'gitlab.test', projectPath: 'acme/ai_tools' }],
        branch: 'feat/runtime-spaces', detached: false, isWorktree: true, inspectedAt: '2026-10-06T00:00:00Z',
      },
    },
  });
  const html = renderToStaticMarkup(React.createElement(QueryClientProvider, { client: cache },
    React.createElement(I18nextProvider, { i18n }, React.createElement(ComposerGitBar, { workspaceId, ...props }))));
  cache.clear();
  return html;
}

test('the git island names the repository and branch, never the upstream it tracks', () => {
  const html = islandMarkup({ onReviewGit: () => {} });
  assert.match(html, /data-composer-git-repository[^>]*>ai_tools</);
  assert.match(html, /feat\/runtime-spaces/);
  assert.doesNotMatch(html, /master/);
  // Review is an icon button now, named for assistive tech.
  assert.match(html, /aria-label="Open git review"/);
  assert.doesNotMatch(html, />Review</);
  assert.doesNotMatch(html, /data-composer-git-mr/);
  // The chip shows line counts only; the per-status file counts live in its label.
  assert.match(html, /data-composer-git-diff[^>]*><span[^>]*>\+12<\/span><span[^>]*>-3<\/span><\/button>/);
  assert.match(html, /aria-label="12 additions, 3 deletions; M1, \?1…"/);
});

test('an open merge request shows as T3 Code draws a pull request, its pipeline as CI, the branch at the right', () => {
  const html = islandMarkup({
    mergeRequest: { iid: 739, title: 'Runtime spaces', others: 1, pipelineStatus: 'failed', state: 'opened', onOpen: () => {} },
  });
  // T3's open PR: the arrow glyph and the bare number, both in the theme's success green.
  assert.match(html, /data-composer-git-mr="open"[^>]*>[\s\S]*lucide-git-pull-request-arrow[\s\S]*739/);
  assert.match(html, /class="[^"]*text-success[^"]*"[^>]*data-composer-git-mr="open"/);
  // The bare number shows; GitLab's !739 stays in the tooltip.
  assert.match(html, /<\/svg>739/);
  // The branch comes last, at the bar's right edge.
  assert.match(html, /data-composer-git-diff[\s\S]*data-composer-git-branch/);
  assert.match(html, /\+1/);
  assert.match(html, /data-composer-git-ci="failed"[^>]*>[\s\S]*CI/);
  assert.match(html, /title="Pipeline failed"/);
});

test('a draft, merged or closed merge request takes its own glyph and tone', () => {
  const { mergeRequestKind } = composerGitBar;
  assert.equal(mergeRequestKind({ state: 'opened', draft: true }), 'draft');
  assert.equal(mergeRequestKind({ state: 'merged' }), 'merged');
  assert.equal(mergeRequestKind({ state: 'closed' }), 'closed');
  assert.equal(mergeRequestKind({ state: 'opened' }), 'open');
});

test('a failed status refresh shows in the island with a retry, not the raw request', () => {
  const cache = new QueryClient();
  const workspaceId = 'workspace';
  const key = ['git', workspaceId, 'status', 'http://runtime.test'];
  cache.setQueryData(key, {
    is_repo: true, branch: 'feature', ahead: 0, behind: 0, files: [], diffStats: { additions: 0, deletions: 0 },
  });
  cache.getQueryCache().find({ queryKey: key })!.setState({
    status: 'error',
    fetchStatus: 'idle',
    error: new Error('Request timed out: GET http://127.0.0.1:54324/api/workspaces/workspace/git/status'),
  });
  const html = renderToStaticMarkup(React.createElement(QueryClientProvider, { client: cache },
    React.createElement(I18nextProvider, { i18n }, React.createElement(ComposerGitBar, { workspaceId }))));
  cache.clear();

  // The last branch stays; the failure reads in place with a way to retry.
  assert.match(html, /feature/);
  assert.match(html, /data-composer-git-status-error[^>]*>[\s\S]*Git status unavailable[\s\S]*Retry/);
  assert.match(html, /title="Couldn&#x27;t read this project&#x27;s Git status\. Developer → Issues has the details\."/);
  assert.doesNotMatch(html, /127\.0\.0\.1/);
});

test('a healthy island shows no status error', () => {
  assert.doesNotMatch(islandMarkup({}), /data-composer-git-status-error/);
});

test('a pipeline status GitLab adds later still reads as CI', () => {
  const html = islandMarkup({
    mergeRequest: { iid: 12, title: 'x', others: 0, pipelineStatus: 'manual', onOpen: () => {} },
  });
  assert.match(html, /data-composer-git-ci="other"/);
  assert.match(html, /title="Pipeline manual"/);
});
test.after(async () => { await vite.close(); hmrServer.close(); });
