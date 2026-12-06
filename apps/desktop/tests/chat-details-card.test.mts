import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DETAIL_ROW_ACTION_CLASS, DETAIL_ROW_CLASS } from '../src/renderer/src/ui/detail-row.ts';

const { chatDetailsOpen } = await import('../src/renderer/src/state/chat-details-store.ts');
const { collectChatSources, sourceLabel } = await import('../src/renderer/src/features/chat/lib/chat-sources.ts');

const source = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const SHELL = '../src/renderer/src/features/chat/components/chat-shell';

test('the details card is on for every chat, off for overflow, an open side panel, or the user', () => {
  // On by default, whatever the sidebar does.
  assert.equal(chatDetailsOpen({ autoOff: false, manual: null }), true);
  // Off when an automatic reason holds it back.
  assert.equal(chatDetailsOpen({ autoOff: true, manual: null }), false);
  // The user's off sticks, even after the automatic reason clears.
  assert.equal(chatDetailsOpen({ autoOff: false, manual: { open: false, autoOff: false } }), false);
  assert.equal(chatDetailsOpen({ autoOff: true, manual: { open: false, autoOff: false } }), false);
  assert.equal(chatDetailsOpen({ autoOff: false, manual: { open: false, autoOff: true } }), false);
  // Opening it over an automatic reason lasts until that reason changes.
  assert.equal(chatDetailsOpen({ autoOff: true, manual: { open: true, autoOff: true } }), true);
  assert.equal(chatDetailsOpen({ autoOff: false, manual: { open: true, autoOff: true } }), true);

  const shell = source(`${SHELL}/chat-shell.tsx`);
  const card = source(`${SHELL}/chat-details-card.tsx`);
  const header = source(`${SHELL}/chat-panel-header.tsx`);
});

test('sources are the pages the chat drew on, newest first, without local apps or repeats', () => {
  const message = (role: string, content: string, args: string[] = []) => ({
    id: `${role}-${content.length}-${args.length}`,
    role,
    content,
    contentParts: args.map((value, index) => ({ type: 'tool_call', id: `t${index}`, name: 'web_fetch', args: value, state: 'completed' })),
  });
  const sources = collectChatSources([
    message('user', 'Read https://github.com/pydantic/pydantic-ai/releases. and http://localhost:3000/app **https://github.com/pydantic/pydantic-ai/releases**'),
    message('assistant', 'See [the PR](https://github.com/pydantic/pydantic-ai/pull/257), then https://github.com/pydantic/pydantic-ai/releases.', [
      '{"url":"https://docs.pydantic.dev/latest/"}',
    ]),
    message('status', 'https://ignored.example.com'),
  ] as never);
  assert.deepEqual(sources, [
    'https://docs.pydantic.dev/latest/',
    'https://github.com/pydantic/pydantic-ai/pull/257',
    'https://github.com/pydantic/pydantic-ai/releases',
  ]);
  assert.equal(sourceLabel('https://github.com/pydantic/pydantic-ai/'), 'github.com/pydantic/pydantic-ai');
});

test('drawings and inline pages add no sources of their own', () => {
  const sources = collectChatSources([
    {
      id: 'a',
      role: 'assistant',
      content: '```svg\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"></svg>\n```\nFrom https://example.com/report.',
      contentParts: [
        { type: 'tool_call', id: 't1', name: 'show_html', args: '{"html":"<script src=\\"https://cdnjs.cloudflare.com/x.js\\"></script>"}', state: 'completed' },
      ],
    },
  ] as never);
  assert.deepEqual(sources, ['https://example.com/report']);
});

test('the details card reads in sections, on a raised glass, over a conversation that stays put', () => {
  const card = source(`${SHELL}/chat-details-card.tsx`);
  const header = source(`${SHELL}/chat-panel-header.tsx`);
  // Where it runs and the ways to leave it (editor, Share, Hand
  // off); the branch with GitLab and the changes; outputs;
  // sources.
  const order = [
    '<SpaceRow',
    '<OpenInMenu path={workspacePath} ssh={workspaceSsh} variant="row" />',
    '<ShareChatButton',
    'data-chat-details-handoff',
    'data-chat-details-branch',
    '<MrOpenInGitlab workspaceId={workspaceId} chatId={chatId} variant="row" />',
    '<WorkspaceMrAction workspaceId={workspaceId} variant="row" />',
    'data-chat-details-changes',
    '<TasksSection',
    '<OutputRows workspaceId={workspaceId}',
    '<SourceRows',
  ].map((needle) => card.indexOf(needle));

  const globals = source('../src/renderer/src/globals.css');

  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(source(`../../../packages/localization/renderer/${locale}/chat.json`));
    for (const key of ['chat_details', 'chat_details_changes', 'chat_details_clean', 'chat_details_detached', 'chat_details_running', 'chat_details_tasks', 'chat_details_watching', 'chat_details_outputs', 'chat_details_outputs_empty', 'chat_details_sources', 'chat_details_view_all', 'chat_details_show_less']) {
      assert.ok(strings[key], `${locale} ${key}`);
    }
  }
});

test("the card's rows are T3 Code's: 32px, 10px gaps and padding, its own row styling", () => {
  assert.deepEqual(
    DETAIL_ROW_CLASS.split(' '),
    ['cairnly-detail-row', 'flex', 'h-8', 'w-full', 'min-w-0', 'items-center', 'gap-2.5', 'rounded-lg', 'px-2.5', 'text-left'],
  );
  assert.ok(DETAIL_ROW_ACTION_CLASS.startsWith(DETAIL_ROW_CLASS), 'an acting row is a row');
  assert.ok(!/hover:bg-/.test(DETAIL_ROW_ACTION_CLASS), "the hover wash is T3's, from the row's own style");
});

test('the card lists every task this chat scheduled, newest first', async () => {
  // A chat can end up with several: the agent's scheduler tool makes one
  // whenever it is asked, and the quick schedules do not stop at one either.
  // Taking the first match left every later task with no row and no way into
  // its form -- invisible from the conversation that made it.
  const { schedulesFromChat } = await import('../src/renderer/src/features/scheduled-tasks/lib/chat-schedules.ts');
  const task = (id: string, chat: string | null) => ({ id, source_chat_id: chat }) as never;
  // The store lists newest first; the rows keep that order.
  const tasks = [task('newest', 'c1'), task('someone-elses', 'c2'), task('oldest', 'c1'), task('from-the-panel', null)];

  assert.deepEqual(schedulesFromChat(tasks, 'c1').map((t) => t.id), ['newest', 'oldest']);
  assert.deepEqual(schedulesFromChat(tasks, 'c2').map((t) => t.id), ['someone-elses']);
  // A chat with nothing scheduled, and the card rendered without a chat at
  // all, both get an empty list rather than undefined to branch on.
  assert.deepEqual(schedulesFromChat(tasks, 'c3'), []);
  assert.deepEqual(schedulesFromChat(tasks, undefined), []);
  assert.deepEqual(schedulesFromChat(tasks, null), []);
  assert.deepEqual(schedulesFromChat([], 'c1'), []);
});
