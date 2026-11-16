import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';

import { SkillRows } from '../src/renderer/src/features/marketplace/components/StoreViews.tsx';
import {
  normalizeStoreSkill,
  type CatalogSkillItem,
  type InstalledCatalogItem,
} from '../src/renderer/src/features/marketplace/lib/catalog.ts';
import { installMarketplaceTarget } from '../src/renderer/src/features/marketplace/lib/install-target.ts';
import {
  installedForKind,
  matchesStoreQuery,
  reviewedInstallState,
  showsStoreEmpty,
} from '../src/renderer/src/features/marketplace/lib/store.ts';

// A Store row for an uploaded skill, as the Marketplace lists it to runtimes
// that install marketplace_archive.
const upload: CatalogSkillItem = normalizeStoreSkill({
  skill_id: 'uploads/skill-submit',
  display_name: 'skill-submit',
  description: 'Send a skill to the Marketplace for review.',
  install_source: 'upload',
  item_id: 'uploads/skill-submit',
  store_type: 'in_house',
  reviewed: true,
  revision_id: 'rev_up_1',
  install_name: 'skill-submit',
  approved_at: '2026-10-18T09:00:00+00:00',
});

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('an uploaded skill is an installable, Official reviewed row', () => {
  assert.equal(upload.source, 'upload');
  assert.equal(upload.installable, true);
  assert.equal(upload.is_official, true);
  assert.deepEqual(upload.reviewed, {
    skill_id: 'uploads/skill-submit',
    revision_id: 'rev_up_1',
    install_name: 'skill-submit',
    approved_at: '2026-10-18T09:00:00+00:00',
  });
  // Not reviewed: there is no way to install it, so it stays unavailable.
  const unreviewed = normalizeStoreSkill({ skill_id: 'uploads/x', display_name: 'x', install_source: 'upload', item_id: 'uploads/x' });
  assert.equal(unreviewed.installable, false);
});

test('the uploaded row renders Install, then Installed', async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: 'en',
    resources: {
      en: {
        marketplace: {
          view_details_for: 'View details for {{title}}',
          install: 'Install',
          filter_installed: 'Installed',
          unavailable: 'Unavailable',
        },
      },
    },
  });
  const render = (installed: boolean) => renderToStaticMarkup(createElement(
    I18nextProvider,
    { i18n },
    createElement(SkillRows, { items: [upload], isInstalled: () => installed, onInstall: () => undefined, onOpen: () => undefined }),
  ));
  const html = render(false);
  assert.match(html, /aria-label="Install"/);
  assert.doesNotMatch(html, /Unavailable/);
  assert.match(render(true), />Installed</);
});

test('the lock entry for uploads/<name> decides Installed, Update and taken', () => {
  const lock = (skill_id: string, revision_id: string) => ({
    global: { 'skill-submit': { skill_id, revision_id, installed_at: '2026-10-17T00:00:00Z' } },
    workspace: {},
  });
  assert.deepEqual(reviewedInstallState(upload, lock('uploads/skill-submit', 'rev_up_1')), { kind: 'installed', scope: 'global' });
  assert.deepEqual(reviewedInstallState(upload, lock('uploads/skill-submit', 'rev_up_0')), { kind: 'update_available', scope: 'global' });
  assert.deepEqual(reviewedInstallState(upload, lock('someone/skill-submit', 'r')), { kind: 'taken', scopes: ['global'] });
  assert.equal(reviewedInstallState(upload, { global: {}, workspace: {} }), null);
});

test('installing an uploaded skill asks the runtime by skill_id', async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    assert.equal(new URL(request.url).pathname, '/api/skills/install');
    bodies.push(JSON.parse(await request.text()));
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  await installMarketplaceTarget({
    runtimeUrl: 'http://127.0.0.1:61234',
    workspaceId: null,
    workspaceRoot: null,
    messages: {
      runtimeNotConnected: 'runtime not connected',
      noActiveWorkspace: 'workspace missing',
      missingInstallReference: 'install reference missing',
      runtimeManagedMcpServer: 'runtime managed',
      mcpConfigurationRequired: 'configuration required',
    },
    target: { kind: 'skill', item: upload },
    destination: 'global',
  });
  assert.deepEqual(bodies, [{ skill_id: 'uploads/skill-submit', display_name: 'skill-submit', target: 'global' }]);
});

test('search matches words in any order, split on separators', () => {
  for (const query of ['submit-skill', 'skill submit', 'SUBMIT_skill', 'subm', 'skill.sub']) {
    assert.equal(matchesStoreQuery(upload, query), true, query);
  }
  assert.equal(matchesStoreQuery(upload, 'submit-pdf'), false);
});

test('the Installed strip narrows with the search like the lists below it', () => {
  const installed: InstalledCatalogItem[] = [
    { kind: 'installed-skill', id: 's1', display_name: 'skill-submit', scope: 'global' },
    { kind: 'installed-skill', id: 's2', display_name: 'pdf', description: 'Read PDF forms', scope: 'global' },
    { kind: 'installed-mcp', id: 'm1', display_name: 'submit-server', scope: 'global' },
  ];
  assert.equal(installedForKind(installed, 'skills').length, 2);
  assert.deepEqual(installedForKind(installed, 'skills', 'submit skill').map((item) => item.id), ['s1']);
  assert.deepEqual(installedForKind(installed, 'skills', 'forms').map((item) => item.id), ['s2']);
  assert.deepEqual(installedForKind(installed, 'mcp', 'submit').map((item) => item.id), ['m1']);
});

test('"No items found" shows only when a search matches nothing anywhere, Installed included', () => {
  assert.equal(showsStoreEmpty({ searching: true, installedMatches: 2 }), false);
  assert.equal(showsStoreEmpty({ searching: true, installedMatches: 0 }), true);
  // Without a search the category's own empty state still explains an empty Store.
  assert.equal(showsStoreEmpty({ searching: false, installedMatches: 5 }), true);
});
