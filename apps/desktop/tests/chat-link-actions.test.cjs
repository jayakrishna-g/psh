const assert = require('node:assert/strict');
const test = require('node:test');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const harness = require('./fixtures/chat-link-harness.cjs');
const { calls } = harness;
const routeChatLink = (...args) => harness.routeChatLink(...args);
const MarkdownResponse = props => React.createElement(harness.MarkdownResponse, props);
const href = 'cairnly://workspace/ws_aaaaaaaaaaaa/chat/chat_bbbbbbbbbbbb';
const session = { paneId: 'pane', workspaceId: 'ws_source', chatId: 'manager_fixture', workspaceRoot: '/project' };
const event = { metaKey: false, ctrlKey: false };
const settle = () => new Promise(resolve => setImmediate(resolve));
test.beforeEach(() => harness.reset());
test.before(() => harness.load());

test('real transcript Markdown retains a clickable chat URL in the displayed title', () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownResponse, null, `[API review](${href})`));
  assert.match(html, /<a[^>]*href="cairnly:\/\/workspace\/ws_aaaaaaaaaaaa\/chat\/chat_bbbbbbbbbbbb"[^>]*>API review<\/a>/);
});

test('Coordinator links from older replies display the stable cairnly URI instead of resolving against localhost', () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownResponse, null,
    '[Analyze Mac disk space](/workspace/ws_5fda516a7672/chat/chat_ab2e12b09f59)'));
  assert.match(html, /href="cairnly:\/\/workspace\/ws_5fda516a7672\/chat\/chat_ab2e12b09f59"/);
  assert.doesNotMatch(html, /href="\/workspace\/|href="https?:\/\/localhost/);
});

test('raw HTML chat references use the same canonical link as Markdown references', () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownResponse, null,
    '<a href="/workspace/ws_aaaaaaaaaaaa/chat/chat_bbbbbbbbbbbb">API review</a>'));
  assert.match(html, /href="cairnly:\/\/workspace\/ws_aaaaaaaaaaaa\/chat\/chat_bbbbbbbbbbbb"/);
});

test('transcript Markdown continues to strip scripts and expanded chat-link destinations', () => {
  const html = renderToStaticMarkup(React.createElement(MarkdownResponse, null,
    '[bad](javascript:alert%281%29) <script>alert(1)</script> [other](cairnly://workspace/ws_a/chat/chat_b?command=run)'));
  assert.doesNotMatch(html, /href="javascript:|<script|href="cairnly:/);
  assert.doesNotMatch(html, /href=""/);
});

test('a chat URL resolves inside Desktop and never opens a browser or file viewer', async () => {
  assert.equal(routeChatLink(href, event, session), true);
  await settle();
  assert.deepEqual(calls.resolutions, [{ url: href, sourceWorkspaceId: 'ws_source', sourceChatId: 'manager_fixture' }]);
  assert.deepEqual(calls.navigation, [{ workspaceId: 'ws_aaaaaaaaaaaa', chatId: 'chat_bbbbbbbbbbbb', registered: false }]);
  assert.deepEqual(calls.external, []);
  assert.deepEqual(calls.files, []);
  assert.deepEqual(calls.browser, []);
});

test('legacy Coordinator references still open their existing conversations', async () => {
  assert.equal(routeChatLink('/workspace/ws_aaaaaaaaaaaa/chat/chat_bbbbbbbbbbbb', event, session), true);
  await settle();
  assert.equal(calls.resolutions.length, 1);
  assert.equal(calls.navigation.length, 1);
  assert.deepEqual(calls.files, []);
});

for (const change of ['closed source', 'hidden source', 'account']) {
  test(`a late link resolution cannot take navigation after ${change} changes`, async () => {
    let finish;
    harness.resolve = () => new Promise(resolve => { finish = resolve; });
    const anchor = { isConnected: true, checkVisibility: () => true, getAttribute: () => href };
    assert.equal(routeChatLink(href, { ...event, currentTarget: anchor }, session), true);
    assert.equal(calls.resolutions.length, 1);
    if (change === 'closed source') anchor.isConnected = false;
    if (change === 'hidden source') anchor.checkVisibility = () => false;
    if (change === 'account') harness.actor = 'bob';
    finish({ workspaceId: 'ws_aaaaaaaaaaaa', chatId: 'chat_bbbbbbbbbbbb', registered: false });
    await settle();
    assert.deepEqual(calls.navigation, []);
  });
}

test('an unavailable chat reports a visible error without starting another conversation', async () => {
  harness.resolve = async () => { throw new Error('Chat not found'); };
  assert.equal(routeChatLink(href, event, session), true);
  await settle();
  assert.equal(calls.errors.length, 1);
  assert.deepEqual(calls.navigation, []);
});

test('ordinary website and project file links retain their existing behavior', () => {
  assert.equal(routeChatLink('https://example.test', event, session), true);
  assert.equal(routeChatLink('src/app.ts', event, session), true);
  assert.deepEqual(calls.browser, [{ pane: 'pane', url: 'https://example.test' }]);
  assert.deepEqual(calls.files, [{ pane: 'pane', path: 'src/app.ts' }]);
});

test('a newly remembered project refreshes its sidebar before navigation and respects a closed source', async () => {
  harness.resolve = async () => ({ workspaceId: 'ws_aaaaaaaaaaaa', chatId: 'chat_bbbbbbbbbbbb', registered: true });
  let refreshed = false;
  let finish;
  const anchor = { isConnected: true, checkVisibility: () => true };
  routeChatLink(href, { ...event, currentTarget: anchor }, session, async () => {
    refreshed = true;
    await new Promise(resolve => { finish = resolve; });
  });
  await settle();
  assert.equal(refreshed, true);
  assert.deepEqual(calls.navigation, []);
  anchor.isConnected = false;
  finish();
  await settle();
  assert.deepEqual(calls.navigation, []);
});
