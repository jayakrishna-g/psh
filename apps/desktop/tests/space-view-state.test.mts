import assert from 'node:assert/strict';
import test from 'node:test';
import * as views from '../src/renderer/src/features/spaces/space-view-state.ts';

const local = { id: 'local', workspaceIds: ['local-project'], lastActiveWorkspaceId: 'local-project' };
const remote = { id: 'remote', workspaceIds: ['remote-project'], lastActiveWorkspaceId: 'remote-project' };

test('review drafts belong to a Space and target, and a submitted snapshot cannot clear newer writing', () => {
  const store = views.createSpaceViewStore();
  assert.equal(typeof store.getState().updateMrReviewDraft, 'function');
  const key = JSON.stringify([5, 1, 'reply', 'thread-1']);
  const read = (spaceId: string, target = key) => store.getState().mrReviewDrafts.get(JSON.stringify([spaceId, target]))?.draft;
  store.getState().updateMrReviewDraft(remote, key, draft => ({ ...draft, body: 'Remote reply', resolve: true, token: 'not retained' }));
  store.getState().updateMrReviewDraft(local, key, draft => ({ ...draft, body: 'Local reply' }));
  const submitted = read(remote.id)!;
  assert.equal(read(local.id)?.body, 'Local reply');
  assert.equal(read(remote.id, JSON.stringify([5, 2, 'reply', 'thread-1'])), undefined);
  assert.equal(read(remote.id, JSON.stringify([5, 1, 'inline', 'thread-1'])), undefined);
  assert.equal('token' in submitted, false);
  store.getState().updateMrReviewDraft(remote, key, draft => ({ ...draft, body: 'Newer remote reply' }));
  assert.equal(store.getState().clearMrReviewDraft(remote.id, key, submitted), false);
  assert.equal(read(remote.id)?.body, 'Newer remote reply');
  assert.equal(store.getState().clearMrReviewDraft(remote.id, key, read(remote.id)), true);
  assert.equal(read(remote.id), undefined);
  assert.equal(read(local.id)?.body, 'Local reply');
  assert.equal(views.createSpaceViewStore().getState().mrReviewDrafts.size, 0, 'Another account session cannot see earlier drafts');
});

test('review drafts retain inline anchors without connection data, and are bounded and pruned by machine', () => {
  const store = views.createSpaceViewStore();
  assert.equal(typeof store.getState().updateMrReviewDraft, 'function');
  const key = JSON.stringify([5, 1, 'inline', 'src/main.ts']);
  store.getState().updateMrReviewDraft(local, key, draft => ({ ...draft, body: 'Check this', line: '12', anchorText: 'return result', side: 'new', headSha: 'reviewed-head', runtimeUrl: 'http://old' }));
  const saved = store.getState().mrReviewDrafts.get(JSON.stringify([local.id, key]))!.draft;
  assert.deepEqual(saved, { body: 'Check this', resolve: false, line: '12', anchorText: 'return result', side: 'new', headSha: 'reviewed-head' });
  store.getState().prune([{ ...local, workspaceIds: [] }]);
  assert.equal(store.getState().mrReviewDrafts.size, 1, 'A machine review draft is not owned by a project folder');
  for (let i = 0; i <= 100; i++) store.getState().updateMrReviewDraft(remote, String(i), draft => ({ ...draft, body: String(i) }));
  assert.equal(store.getState().mrReviewDrafts.size, 100);
  assert.equal(store.getState().mrReviewDrafts.has(JSON.stringify([remote.id, '0'])), false);
  store.getState().prune([local]);
  assert.equal(store.getState().mrReviewDrafts.size, 0);
});

test('MR browsing controls are retained per Space without retaining server responses or credentials', () => {
  const store = views.createSpaceViewStore();
  assert.equal(typeof store.getState().updateMrHub, 'function');
  store.getState().updateMrHub(local, view => ({ ...view, scope: 'all', pane: 'actions', search: 'local fix', sortOrder: 'project_asc', collapsedProjects: ['team/local'] }));
  store.getState().updateMrHub(remote, view => ({ ...view, perspective: 'reviewer', search: 'remote fix', token: 'private', runtimeUrl: 'http://old', response: { title: 'Not a UI preference' } }));
  assert.equal(store.getState().mrHubViews.get(local.id)?.search, 'local fix');
  assert.equal(store.getState().mrHubViews.get(local.id)?.sortOrder, 'project_asc');
  assert.equal(store.getState().mrHubViews.get(local.id)?.pane, 'actions');
  assert.deepEqual(store.getState().mrHubViews.get(local.id)?.collapsedProjects, ['team/local']);
  assert.deepEqual(store.getState().mrHubViews.get(remote.id), { scope: 'created_by_me', perspective: 'reviewer', pane: 'review', search: 'remote fix', sortOrder: 'updated_desc', collapsedProjects: [] });
  store.getState().prune([remote]);
  assert.equal(store.getState().mrHubViews.has(local.id), false);
  assert.equal(views.createSpaceViewStore().getState().mrHubViews.size, 0);
  for (let i = 0; i <= 100; i += 1) store.getState().updateMrHub({ ...local, id: 'space-' + i }, view => ({ ...view, search: String(i) }));
  assert.equal(store.getState().mrHubViews.size, 100);
  assert.equal(store.getState().mrHubViews.has('space-0'), false);
});

test('Personalization edits follow their machine and stale saves cannot erase newer edits', () => {
  const store = views.createSpaceViewStore();
  store.getState().updateCustomizationDraft(remote, () => ({ tone: 'concise', custom_instructions: 'Remote edit' }));
  store.getState().updateCustomizationDraft(local, () => ({ custom_instructions: 'Local edit' }));
  const submitted = store.getState().customizationDrafts.get(remote.id)!;
  store.getState().updateCustomizationDraft(remote, draft => ({ ...draft, custom_instructions: 'Newer edit' }));
  store.getState().clearCustomizationDraft(remote.id, submitted);
  assert.deepEqual(store.getState().customizationDrafts.get(remote.id), { tone: 'concise', custom_instructions: 'Newer edit' });
  assert.equal(store.getState().customizationDrafts.get(local.id)?.custom_instructions, 'Local edit');
  store.getState().prune([{ ...remote, workspaceIds: [] }]);
  assert.equal(store.getState().customizationDrafts.has(local.id), false);
  assert.equal(store.getState().customizationDrafts.get(remote.id)?.custom_instructions, 'Newer edit');
  store.getState().clearCustomizationDraft(remote.id, store.getState().customizationDrafts.get(remote.id));
  assert.equal(store.getState().customizationDrafts.size, 0);
  assert.equal(views.createSpaceViewStore().getState().customizationDrafts.size, 0, 'A fresh account session has no previous drafts');
});

test('Personalization drafts have bounded session retention', () => {
  const store = views.createSpaceViewStore();
  for (let index = 0; index <= 100; index += 1) {
    store.getState().updateCustomizationDraft({ ...local, id: 'space-' + index }, () => ({ custom_instructions: 'Edit ' + index }));
  }
  assert.equal(store.getState().customizationDrafts.size, 100);
  assert.equal(store.getState().customizationDrafts.has('space-0'), false);
  assert.equal(store.getState().customizationDrafts.get('space-100')?.custom_instructions, 'Edit 100');
});

test('each Space restores its own page, settings section and chat without storing transport data', () => {
  assert.equal(typeof views.createSpaceViewStore, 'function');
  const store = views.createSpaceViewStore();
  store.getState().remember(local, '/settings?section=memory&access_token=secret');
  store.getState().remember(remote, '/workspace/remote-project/chat/chat-one?token=secret');
  assert.equal(store.getState().restore(local), '/settings?section=memory');
  assert.equal(store.getState().restore(remote), '/workspace/remote-project/chat/chat-one');
  store.getState().remember(remote, '/mr-hub?project=12&iid=34&runtimeUrl=http://old');
  assert.equal(store.getState().restore(remote), '/mr-hub?project=12&iid=34');
  assert.ok(!JSON.stringify(store.getState().views).includes('secret'));
});

test('GitLab import retains only its safe route and per-machine inputs within the account session', () => {
  const store = views.createSpaceViewStore();
  store.getState().remember(local, '/workspace/add?step=gitlab&token=secret');
  assert.equal(store.getState().restore(local), '/workspace/add?step=gitlab');
  store.getState().updateGitlabImport(local, () => ({ search: 'local repo', cloneRoot: '~/Local' }));
  store.getState().updateGitlabImport(remote, () => ({ search: 'remote repo', cloneRoot: '~/Remote' }));
  assert.deepEqual(store.getState().gitlabImportViews.get(local.id), { search: 'local repo', cloneRoot: '~/Local' });
  store.getState().prune([remote]);
  assert.equal(store.getState().gitlabImportViews.has(local.id), false);
  assert.equal(store.getState().gitlabImportViews.get(remote.id)?.cloneRoot, '~/Remote');
  assert.equal(views.createSpaceViewStore().getState().gitlabImportViews.size, 0);
  for (let index = 0; index <= 100; index += 1) {
    store.getState().updateGitlabImport({ ...remote, id: 'space-' + index }, () => ({ search: '', cloneRoot: '~/Projects' }));
  }
  assert.equal(store.getState().gitlabImportViews.size, 100);
  assert.equal(store.getState().gitlabImportViews.has('space-0'), false);
});

test('MR review selections are bounded, machine-specific and contain no response data', () => {
  const store = views.createSpaceViewStore();
  store.getState().updateMrReview(local, '5!1:creator', () => ({ tab: 'build', layout: 'split', selectedPath: 'src/app.ts', response: { token: 'secret' } }));
  store.getState().updateMrReview(remote, '5!1:creator', () => ({ tab: 'feedback', layout: 'unified', selectedPath: null }));
  const view = (spaceId: string, key: string) => store.getState().mrReviewViews.get(JSON.stringify([spaceId, key]))?.view;
  assert.deepEqual(view(local.id, '5!1:creator'), { tab: 'build', layout: 'split', selectedPath: 'src/app.ts' });
  assert.equal(view(remote.id, '5!1:creator')?.tab, 'feedback');
  assert.equal(view(local.id, '5!2:creator'), undefined);
  assert.equal(view(local.id, '5!1:reviewer'), undefined);
  store.getState().prune([remote]);
  assert.equal(view(local.id, '5!1:creator'), undefined);
  assert.equal(views.createSpaceViewStore().getState().mrReviewViews.size, 0);
  for (let i = 0; i <= 100; i++) store.getState().updateMrReview(remote, `5!${i}:creator`, () => ({ tab: 'all', layout: 'split', selectedPath: null }));
  assert.equal(store.getState().mrReviewViews.size, 100);
  assert.equal(view(remote.id, '5!0:creator'), undefined);
});

test('pipeline inspection retains only bounded job selections for its Space and run', () => {
  const store = views.createSpaceViewStore();
  assert.equal(typeof store.getState().updateMrBuild, 'function');
  const key = JSON.stringify(['https://gitlab.test/team/repo/-/merge_requests/1', 5, 1, 7]);
  const read = (spaceId: string, pipelineKey = key) => store.getState().mrBuildViews.get(JSON.stringify([spaceId, pipelineKey]))?.view;
  store.getState().updateMrBuild(local, key, () => ({ openJobKeys: ['gitlab:12'], trace: 'not retained', runtimeUrl: 'http://old' }));
  store.getState().updateMrBuild(remote, key, () => ({ openJobKeys: [] }));
  store.getState().updateMrBuild(remote, key, previous => previous ?? { openJobKeys: ['gitlab:12'] });
  assert.deepEqual(read(local.id), { openJobKeys: ['gitlab:12'] });
  assert.deepEqual(read(remote.id), { openJobKeys: [] }, 'An explicit collapse is not an unvisited pipeline');
  assert.equal(read(remote.id, 'another-pipeline'), undefined);
  assert.equal(views.createSpaceViewStore().getState().mrBuildViews.size, 0);
  store.getState().prune([remote]);
  assert.equal(read(local.id), undefined);
  store.getState().updateMrBuild(remote, key, () => ({ openJobKeys: Array.from({ length: 105 }, (_, index) => `gitlab:${index}`) }));
  assert.equal(read(remote.id)?.openJobKeys.length, 100);
  assert.equal(read(remote.id)?.openJobKeys.at(-1), 'gitlab:104');
  for (let i = 0; i <= 100; i++) store.getState().updateMrBuild(remote, String(i), () => ({ openJobKeys: [] }));
  assert.equal(store.getState().mrBuildViews.size, 100);
  assert.equal(read(remote.id, '0'), undefined);
  store.getState().prune([]);
  assert.equal(store.getState().mrBuildViews.size, 0);
});

test('removed or foreign projects never restore into another machine', () => {
  assert.equal(typeof views.createSpaceViewStore, 'function');
  const store = views.createSpaceViewStore();
  store.getState().remember(remote, '/marketplace');
  store.getState().remember(remote, '/workspace/local-project/chat/private-chat');
  assert.equal(store.getState().restore(remote), '/marketplace');
  store.getState().remember(remote, '/workspace/remote-project/chat/chat-one');
  assert.equal(store.getState().restore({ ...remote, workspaceIds: [], lastActiveWorkspaceId: null }), '/workspace');
  assert.equal(store.getState().restore({ ...remote, workspaceIds: ['new-project'], lastActiveWorkspaceId: 'new-project' }), '/workspace/new-project/chat/new');
});

test('transient setup and external routes do not replace the retained working page', () => {
  assert.equal(typeof views.createSpaceViewStore, 'function');
  const store = views.createSpaceViewStore();
  store.getState().remember(local, '/settings?section=appearance');
  for (const href of ['/login?token=secret', '/workspace/add/ssh', '/developer', 'https://outside.test/workspace', '//outside.test/marketplace', '/workspace/%zz/chat/bad']) {
    store.getState().remember(local, href);
    assert.equal(store.getState().restore(local), '/settings?section=appearance');
  }
  store.getState().prune([remote]);
  assert.equal(store.getState().restore(local), '/workspace/local-project/chat/new');
  assert.equal(views.createSpaceViewStore().getState().restore(remote), '/workspace/remote-project/chat/new', 'A new account/session starts with no previous account views');
});

test('memory selections belong to one Space/project and removed owners lose their preferences', () => {
  const store = views.createSpaceViewStore();
  store.getState().updateMemory(local, null, () => ({ selectedKey: 'global:note.md', treeCollapsed: true }));
  store.getState().updateMemory(remote, null, () => ({ selectedKey: 'global:other.md', treeCollapsed: false }));
  store.getState().updateMemory(remote, 'remote-project', () => ({ selectedKey: 'workspace:project.md', treeCollapsed: false }));
  store.getState().updateMemory(remote, 'local-project', () => ({ selectedKey: 'workspace:foreign.md', treeCollapsed: true }));
  const memory = (spaceId: string, project: string | null) => store.getState().memoryViews.get(JSON.stringify([spaceId, project]))?.view;
  assert.deepEqual(memory('local', null), { selectedKey: 'global:note.md', treeCollapsed: true });
  assert.equal(memory('remote', null)?.selectedKey, 'global:other.md');
  assert.equal(memory('remote', 'remote-project')?.selectedKey, 'workspace:project.md');
  assert.equal(memory('remote', 'local-project'), undefined, 'A foreign project cannot borrow this Space preferences');
  store.getState().prune([{ ...remote, workspaceIds: [], lastActiveWorkspaceId: null }]);
  assert.equal(memory('local', null), undefined);
  assert.equal(memory('remote', 'remote-project'), undefined);
  assert.equal(memory('remote', null)?.selectedKey, 'global:other.md', 'Removing a project preserves its machine memory selection');
  assert.equal(views.createSpaceViewStore().getState().memoryViews.size, 0, 'A replacement account session starts empty');
});

test('memory preferences are bounded while recently changed views remain restorable', () => {
  const store = views.createSpaceViewStore();
  const space = { ...remote, workspaceIds: Array.from({ length: 101 }, (_, index) => `project-${index}`) };
  for (const workspaceId of space.workspaceIds.slice(0, 100)) {
    store.getState().updateMemory(space, workspaceId, () => ({ selectedKey: 'workspace:note.md', treeCollapsed: false }));
  }
  store.getState().updateMemory(space, 'project-0', view => ({ ...view, treeCollapsed: true }));
  store.getState().updateMemory(space, 'project-100', () => ({ selectedKey: 'workspace:last.md', treeCollapsed: false }));
  assert.equal(store.getState().memoryViews.size, 100);
  assert.equal(store.getState().memoryViews.has(JSON.stringify(['remote', 'project-1'])), false);
  assert.equal(store.getState().memoryViews.get(JSON.stringify(['remote', 'project-0']))?.view.treeCollapsed, true);
  assert.equal(store.getState().memoryViews.get(JSON.stringify(['remote', 'project-100']))?.view.selectedKey, 'workspace:last.md');
});

test('Marketplace controls retain independent choices and forget only removed project selection', () => {
  const store = views.createSpaceViewStore();
  store.getState().updateMarketplace(local, view => ({ ...view, search: 'local tools', workspaceId: 'local-project' }));
  store.getState().updateMarketplace(remote, view => ({ ...view, kindFilter: 'mcp', statusFilter: 'community', search: 'build tools', selectedCategories: ['development'], workspaceId: 'remote-project' }));
  assert.equal(store.getState().marketplaceViews.get('local')?.search, 'local tools');
  assert.deepEqual(store.getState().marketplaceViews.get('remote'), {
    kindFilter: 'mcp', statusFilter: 'community', search: 'build tools', selectedCategories: ['development'], workspaceId: 'remote-project',
  });
  store.getState().prune([local, { ...remote, workspaceIds: [], lastActiveWorkspaceId: null }]);
  assert.equal(store.getState().marketplaceViews.get('remote')?.workspaceId, null);
  assert.equal(store.getState().marketplaceViews.get('remote')?.search, 'build tools');
  assert.equal(store.getState().marketplaceViews.get('local')?.workspaceId, 'local-project');
  store.getState().prune([local]);
  assert.equal(store.getState().marketplaceViews.has('remote'), false);
  assert.equal(views.createSpaceViewStore().getState().marketplaceViews.size, 0);
});

test('Marketplace retention is bounded and cannot save a foreign project target', () => {
  const store = views.createSpaceViewStore();
  for (let index = 0; index <= 100; index += 1) {
    store.getState().updateMarketplace({ ...local, id: `space-${index}` }, view => ({ ...view, search: `search-${index}`, workspaceId: 'remote-project' }));
  }
  assert.equal(store.getState().marketplaceViews.size, 100);
  assert.equal(store.getState().marketplaceViews.has('space-0'), false);
  assert.equal(store.getState().marketplaceViews.get('space-100')?.search, 'search-100');
  assert.equal(store.getState().marketplaceViews.get('space-100')?.workspaceId, null);
});
