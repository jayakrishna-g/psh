import { createInstance } from 'i18next';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';

import { INSTALLED_PREVIEW_COUNT, InstalledStrip, McpRows, SkillRows } from '../src/renderer/src/features/marketplace/components/StoreViews.tsx';
import {
  catalogMetricTarget,
  type CatalogMcpItem,
  type CatalogSkillItem,
} from '../src/renderer/src/features/marketplace/lib/catalog.ts';

test('Store rows show icon, name, one-line description and the install action', async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: {
      en: {
        marketplace: {
          description_unavailable: 'No description provided.',
          view_details_for: 'View details for {{title}}',
          install: 'Install',
          filter_installed: 'Installed',
          unavailable: 'Unavailable',
          installs_count_one: '{{formatted}} install',
          installs_count_other: '{{formatted}} installs',
        },
      },
    },
  });
  const item: CatalogSkillItem = {
    kind: 'skill',
    id: 'community:acme/skills/review',
    source: 'community',
    store_type: 'community',
    item_id: 'acme/skills/review',
    display_name: 'Review',
    description: 'Review changes.',
    tags: [],
    icon: 'data:image/png;base64,AAAA',
    is_official: false,
    installable: true,
  };
  const render = (items: CatalogSkillItem[], installed: boolean) => renderToStaticMarkup(createElement(
    I18nextProvider,
    { i18n },
    createElement(SkillRows, {
      items,
      isInstalled: () => installed,
      onInstall: () => undefined,
      onOpen: () => undefined,
    }),
  ));

  const html = render([item], false);
  assert.match(html, /<img src="data:image\/png;base64,AAAA"/);
  assert.match(html, /Review changes\./);
  assert.match(html, /View details for Review/);
  // A quiet + button: the label is its accessible name (and tooltip), not visible text.
  assert.match(html, /aria-label="Install"/);
  assert.doesNotMatch(html, />Install</);

  const monogram = render([{ ...item, icon: 'https://example.com/a.png', description: '', installs: 355277 }], true);
  assert.doesNotMatch(monogram, /<img/);
  assert.match(monogram, />R</);
  // skills.sh sends no descriptions, so rows say who publishes the skill and how widely it's used.
  assert.match(monogram, /acme · 355\.3K installs/);
  assert.match(monogram, />Installed</);

  const bare = render([{ ...item, source: 'yaml', item_id: 'review', description: '', installs: undefined }], false);
  assert.match(bare, /No description provided\./);
});

test('Installed shows a preview and keeps the rest behind Show all', async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: {
      en: {
        marketplace: {
          filter_installed: 'Installed',
          installed_show_all: 'Show all {{count}}',
          installed_show_less: 'Show less',
          view_details_for: 'View details for {{title}}',
          scope_global: 'Global',
        },
      },
    },
  });
  const installed = (count: number) => Array.from({ length: count }, (_, index) => ({
    kind: 'installed-skill' as const,
    id: `skill:global:skill-${index}`,
    display_name: `skill-${index}`,
    scope: 'global',
  }));
  const render = (count: number) => renderToStaticMarkup(createElement(
    I18nextProvider,
    { i18n },
    createElement(InstalledStrip, { items: installed(count), onOpen: () => undefined }),
  ));
  const tiles = (html: string) => html.match(/View details for skill-/g)?.length ?? 0;

  const many = render(12);
  assert.equal(tiles(many), INSTALLED_PREVIEW_COUNT);
  assert.match(many, />Show all 12</);
  assert.match(many, /aria-expanded="false"/);
  assert.match(many, /Installed/);

  const few = render(INSTALLED_PREVIEW_COUNT);
  assert.equal(tiles(few), INSTALLED_PREVIEW_COUNT);
  assert.doesNotMatch(few, /Show all/);

  assert.equal(render(0), '');

  // A location the runtime couldn't place shows no label, never the word "unknown".
  const unplaced = renderToStaticMarkup(createElement(
    I18nextProvider,
    { i18n },
    createElement(InstalledStrip, {
      items: [{ kind: 'installed-skill' as const, id: 'skill:unknown:orphan', display_name: 'orphan', scope: 'unknown' }],
      onOpen: () => undefined,
    }),
  ));
  assert.match(unplaced, /orphan/);
  assert.doesNotMatch(unplaced, /unknown/);

  // Installed uses the Store rows: the description, with the location on the right;
  // with no description, the location becomes the second line instead.
  const described = renderToStaticMarkup(createElement(
    I18nextProvider,
    { i18n },
    createElement(InstalledStrip, {
      items: [
        { kind: 'installed-skill' as const, id: 'skill:global:review', display_name: 'review', description: 'Reviews changes.', scope: 'global' },
        { kind: 'installed-skill' as const, id: 'skill:global:bare', display_name: 'bare', scope: 'global' },
      ],
      onOpen: () => undefined,
    }),
  ));
  assert.match(described, /Reviews changes\.[\s\S]*>Global</);
  assert.equal(described.match(/>Global</g)?.length, 2);
  assert.doesNotMatch(described, /rounded-lg border bg-background/);
  // Rows carry the full subtitle as hover text, since it's cut to one line.
  assert.match(described, /title="Reviews changes\."/);

  // No description and no known location still leaves two lines.
  const blank = renderToStaticMarkup(createElement(
    I18nextProvider,
    { i18n },
    createElement(InstalledStrip, {
      items: [{ kind: 'installed-skill' as const, id: 'skill:x:blank', display_name: 'blank', scope: 'unknown' }],
      onOpen: () => undefined,
    }),
  ));
  assert.match(blank, /description_unavailable|No description provided/);
});

test('MCP rows fall back to the author, never a wall of placeholders', async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: { en: { marketplace: {
      description_unavailable: 'No description provided.',
      view_details_for: 'View details for {{title}}',
      install: 'Install',
      filter_installed: 'Installed',
      unavailable: 'Unavailable',
    } } },
  });
  const server = (overrides: Partial<CatalogMcpItem>): CatalogMcpItem => ({
    kind: 'mcp-server',
    id: 'mcp:github',
    display_name: 'GitHub',
    description: '',
    tags: [],
    ...overrides,
  } as CatalogMcpItem);
  const render = (item: CatalogMcpItem) => renderToStaticMarkup(createElement(
    I18nextProvider,
    { i18n },
    createElement(McpRows, { items: [item], isInstalled: () => false, onInstall: () => undefined, onOpen: () => undefined }),
  ));
  assert.match(render(server({ description: 'Work with issues.' })), /Work with issues\./);
  assert.match(render(server({ author: 'acme' })), />acme</);
  assert.match(render(server({ author: 'AIF catalog' })), /No description provided\./);
  assert.match(render(server({})), /No description provided\./);
});

test('MCP install metrics name Registry servers by their canonical identity', () => {
  const skill: CatalogSkillItem = {
    kind: 'skill',
    id: 'community:anthropics/skills/pdf',
    source: 'community',
    item_id: 'anthropics/skills/pdf',
    display_name: 'PDF',
    description: 'Work with PDFs.',
    tags: [],
    is_official: false,
    installable: true,
  };
  const mcp: CatalogMcpItem = {
    kind: 'mcp-server',
    id: 'registry:io.github.acme/calendar',
    server_id: 'registry:io.github.acme/calendar',
    registry_name: 'io.github.acme/calendar',
    source: 'mcp-registry',
    name: 'Calendar',
    display_name: 'Calendar',
    description: 'Calendar tools.',
    version: '1.2.3',
    transport: 'stdio',
    command: 'npx',
    author: 'Acme',
  };

  assert.deepEqual(catalogMetricTarget(skill), {
    resource_type: 'skill',
    resource_id: 'anthropics/skills/pdf',
    source: 'community',
  });
  assert.deepEqual(catalogMetricTarget(mcp), {
    resource_type: 'mcp_server',
    resource_id: 'io.github.acme/calendar',
    source: 'mcp-registry',
    metadata: {
      registry_name: 'io.github.acme/calendar',
      display_name: 'Calendar',
      description: 'Calendar tools.',
      version: '1.2.3',
      transport: 'stdio',
      command: 'npx',
      author: 'Acme',
    },
  });
});
