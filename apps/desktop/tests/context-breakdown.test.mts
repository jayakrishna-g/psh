import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';

import {
  buildContextBreakdownView,
  formatContextShare,
  formatContextTokens,
} from '../src/renderer/src/features/chat/lib/context-breakdown.ts';

const { ContextBreakdownPanel } = await import(
  '../src/renderer/src/features/chat/components/context-breakdown-panel.tsx'
);

await createInstance().use(initReactI18next).init({ lng: 'en', resources: { en: { chat: {} } } });

// Translations stand in as the key itself, with any values after it.
const t = (key: string, options: Record<string, unknown> = {}) =>
  [key, ...Object.values(options).map(String)].join(' ');

const breakdown = {
  context_window: 1_000_000,
  used_tokens: 694_700,
  auto_compact_tokens: 967_000,
  measured: true,
  request_tokens: 694_700,
  cached_tokens: 680_000,
  categories: [
    { id: 'messages' as const, tokens: 627_500 },
    { id: 'system_prompt' as const, tokens: 10_100 },
    { id: 'system_tools' as const, tokens: 18_800, count: 51 },
    { id: 'mcp_tools' as const, tokens: 17_600, count: 30 },
    { id: 'memory' as const, tokens: 10_300 },
    { id: 'skills' as const, tokens: 8_400 },
    { id: 'mcp_instructions' as const, tokens: 2_000 },
  ],
  mcp_servers: [
    { server: 'mr_hub', tools: 4, tokens: 4_300 },
    { server: 'desktop_mcp', tools: 26, tokens: 13_300 },
  ],
};

test('the panel lists what fills the context and the room left', () => {
  const view = buildContextBreakdownView(breakdown, { tokens: 1, window: 1 });

  assert.deepEqual(view.rows.map((row) => row.id), [
    'messages', 'system_tools', 'mcp_tools', 'memory', 'system_prompt', 'skills', 'mcp_instructions',
  ]);
  assert.equal(formatContextShare(view.rows[0].share), '62.7%');
  assert.deepEqual(
    view.reserveRows.map((row) => [row.id, row.tokens]),
    [['autocompact_buffer', 33_000], ['free_space', 1_000_000 - 694_700 - 33_000]],
  );
  assert.equal(view.untilAutoCompact, 967_000 - 694_700);
  assert.equal(view.usedShare, 0.6947);
  // Largest server first; the tool count across servers.
  assert.deepEqual(view.mcpServers.map((server) => server.server), ['desktop_mcp', 'mr_hub']);
  assert.equal(view.mcpToolCount, 30);
});

test('before the runtime answers, the ring total stands in for the conversation', () => {
  const view = buildContextBreakdownView(undefined, { tokens: 36_118, window: 1_000_000 });

  assert.deepEqual(view.rows.map((row) => [row.id, row.tokens]), [['messages', 36_118]]);
  assert.equal(view.untilAutoCompact, null);
  assert.equal(view.measured, false);
  assert.deepEqual(view.reserveRows.map((row) => row.id), ['free_space']);
});

test('token figures read like the ring', () => {
  assert.equal(formatContextTokens(627_500), '627.5k');
  assert.equal(formatContextTokens(1_000_000), '1M');
  assert.equal(formatContextTokens(33_000), '33k');
  assert.equal(formatContextTokens(950), '950');
  assert.equal(formatContextShare(null), '—');
});

const chat = { inputTokens: 1_350_000, cachedTokens: 1_228_500 };

function render(props: Partial<Parameters<typeof ContextBreakdownPanel>[0]> = {}) {
  return renderToStaticMarkup(React.createElement(ContextBreakdownPanel, {
    t,
    view: buildContextBreakdownView(breakdown, { tokens: null, window: null }, chat),
    totalTokens: 1_400_000,
    onCompact: () => {},
    ...props,
  }));
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('the breakdown starts closed under the totals', () => {
  const html = render();
  assert.match(html, /aria-expanded="false"[^>]*>.*context_breakdown/s);
  assert.doesNotMatch(html, /data-context-row/);
  assert.doesNotMatch(html, /context_estimated_warning/);
  // The figures that are the provider's own stay in view.
  assert.match(text(html), /context_used_percent 69% 694\.7k \/ 1M/);
  assert.match(text(html), /context_cached_last_request 680k/);
});

test('opened, the breakdown says its parts are estimates', () => {
  const html = render({ defaultBreakdownOpen: true });
  assert.match(html, /aria-expanded="true"[^>]*>.*context_breakdown/s);
  assert.match(html, /role="note"[^>]*data-context-estimate-note[^>]*>.*context_estimated_warning/s);
  assert.ok(html.indexOf('context_estimated_warning') < html.indexOf('data-context-row'));
});

test('each row shows its label, tokens and share of the window', () => {
  const html = text(render({ defaultBreakdownOpen: true }));

  assert.match(html, /context_used_percent 69%/);
  assert.match(html, /694\.7k \/ 1M/);
  assert.match(html, /context_category_messages 627\.5k 62\.7%/);
  assert.match(html, /context_category_system_tools 18\.8k 1\.9%/);
  assert.match(html, /context_autocompact_buffer 33k 3\.3%/);
  assert.match(html, /context_free_space 272\.3k 27\.2%/);
  assert.match(html, /context_until_autocompact 272\.3k/);
  assert.match(html, /context_chat_usage 1\.4M/);
  assert.doesNotMatch(html, /context_not_measured/);
});

test('the MCP tools list starts folded, under its tool count', () => {
  const html = render({ defaultBreakdownOpen: true });
  assert.match(html, /aria-expanded="false"[^>]*>.*context_category_mcp_tools.*30/s);
  assert.doesNotMatch(html, /desktop_mcp/);
});

test('compacting is offered when the chat can compact, and only then', () => {
  const enabled = render();
  const busy = render({ compactDisabled: true });
  const unavailable = render({ onCompact: undefined });
  const button = (html: string) => html.match(/<button[^>]*>context_compact_session<\/button>/)?.[0] ?? '';

  // The attribute, not the `disabled:` styles in the class.
  assert.doesNotMatch(button(enabled), /\sdisabled=/);
  assert.match(button(busy), /\sdisabled=/);
  assert.equal(button(unavailable), '');
});

test('an unmeasured chat says when the rest is measured', () => {
  const html = text(render({
    view: buildContextBreakdownView(undefined, { tokens: 36_118, window: 1_000_000 }),
    defaultBreakdownOpen: true,
  }));
  assert.match(html, /context_not_measured/);
  assert.match(html, /auto_compacts_when_full/);
});

test('cached input is shown for the last request and the whole chat', () => {
  const view = buildContextBreakdownView(breakdown, { tokens: null, window: null }, chat);
  assert.deepEqual(
    view.cacheRows.map((row) => [row.id, row.cached, row.input]),
    [['last_request', 680_000, 694_700], ['chat', 1_228_500, 1_350_000]],
  );

  const html = text(render());
  assert.match(html, /context_cached_last_request 680k 97\.9%/);
  assert.match(html, /context_cached_chat 1\.2M 91\.0%/);
});

test('a cache count is left out when the provider gave none', () => {
  const unmeasured = buildContextBreakdownView(
    { ...breakdown, request_tokens: null, cached_tokens: null },
    { tokens: null, window: null },
  );
  assert.deepEqual(unmeasured.cacheRows, []);
  // More cached than sent is a provider quirk; never over 100%.
  const odd = buildContextBreakdownView({ ...breakdown, request_tokens: 100, cached_tokens: 250 }, { tokens: null, window: null });
  assert.deepEqual(odd.cacheRows.map((row) => [row.cached, row.share]), [[100, 1]]);
});
