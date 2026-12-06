import assert from 'node:assert/strict';
import test from 'node:test';

import { AIF_CATALOG_PUBLISHER } from 'cairnly-runtime-bindings/catalog';
import { catalogErrorsForSelection } from '../src/renderer/src/features/marketplace/lib/catalog-status.ts';
import {
  mergeInstalledSkills,
  type CatalogMcpItem,
  type CatalogSkillItem,
  type InstalledCatalogItem,
} from '../src/renderer/src/features/marketplace/lib/catalog.ts';
import {
  catalogItemForInstalled,
  compactCount,
  installedForKind,
  isAifCatalogPlaceholder,
  isInlineImageIcon,
  monogramInitials,
  monogramLetter,
  monogramTone,
  skillDeveloper,
  skillFallbackSubtitle,
  skillSourceUrl,
  skillTagline,
} from '../src/renderer/src/features/marketplace/lib/store.ts';

const officialSkill: CatalogSkillItem = {
  kind: 'skill',
  id: 'official:review',
  source: 'aif',
  item_id: 'review',
  display_name: 'Review',
  description: 'Review changes.',
  tags: [],
  is_official: true,
  installable: true,
};

const communitySkill: CatalogSkillItem = {
  ...officialSkill,
  id: 'community:writer',
  source: 'community',
  store_type: 'community',
  item_id: 'acme/skills/writer',
  display_name: 'Writer',
  is_official: false,
  verified: true,
};

const installedSkill: InstalledCatalogItem = {
  kind: 'installed-skill',
  id: 'skill:workspace:Review',
  display_name: 'Review',
  description: 'Review changes.',
  scope: 'workspace',
};

test('icons render only inline images, otherwise a letter monogram', () => {
  assert.equal(isInlineImageIcon('data:image/png;base64,AAAA'), true);
  assert.equal(isInlineImageIcon('https://avatars.githubusercontent.com/u/1'), false);
  assert.equal(isInlineImageIcon(''), false);
  assert.equal(isInlineImageIcon(undefined), false);
  assert.equal(monogramLetter('writer'), 'W');
  assert.equal(monogramLetter('  '), '?');
});

test('monograms use up to two initials and a stable tint per name', () => {
  assert.equal(monogramInitials('team-calendar'), 'TC');
  assert.equal(monogramInitials('grill_with docs'), 'GW');
  assert.equal(monogramInitials('tdd'), 'T');
  assert.equal(monogramInitials('  '), '?');
  // Same name, same tint; within the palette; names differing only by case match.
  assert.equal(monogramTone('team-calendar', 8), monogramTone('team-calendar', 8));
  assert.equal(monogramTone('Team-Calendar', 8), monogramTone('team-calendar', 8));
  const tones = ['team-apps', 'team-base', 'team-doc', 'team-im', 'grill-me', 'tdd'].map((name) => monogramTone(name, 8));
  assert.ok(tones.every((tone) => tone >= 0 && tone < 8));
  assert.ok(new Set(tones).size > 1, 'similar names should not all share one tint');
});

test('the AIF placeholder publisher is recognised through the shared constant', () => {
  assert.equal(AIF_CATALOG_PUBLISHER, 'AIF catalog');
  assert.equal(isAifCatalogPlaceholder(AIF_CATALOG_PUBLISHER), true);
  assert.equal(isAifCatalogPlaceholder('anthropics'), false);
  assert.equal(isAifCatalogPlaceholder(undefined), false);
  // Rows leave the placeholder out instead of showing it.
  const aifSkill = { ...officialSkill, source: 'aif' as const, author: undefined, publisher: AIF_CATALOG_PUBLISHER, installs: 120 };
  assert.equal(skillFallbackSubtitle(aifSkill, (count) => `${count} installs`), '120 installs');
});

test('skills without a description fall back to publisher and installs', () => {
  const installs = (count: number) => `${compactCount(count, 'en')} installs`;
  assert.equal(compactCount(1234567, 'en'), '1.2M');
  // Invalid or empty language tags fall back to the default locale instead of throwing.
  assert.doesNotThrow(() => compactCount(1200, ''));
  assert.doesNotThrow(() => compactCount(1200, 'not a locale!'));
  assert.equal(skillFallbackSubtitle({ ...communitySkill, installs: 355277 }, installs), 'acme · 355.3K installs');
  assert.equal(skillFallbackSubtitle({ ...communitySkill, installs: undefined }, installs), 'acme');
  assert.equal(skillFallbackSubtitle({ ...officialSkill, author: undefined, publisher: undefined, installs: 0 }, installs), null);
});

test('skill page helpers derive tagline, developer and a safe source link', () => {
  assert.equal(skillTagline('Writes docs. Also reviews them.'), 'Writes docs.');
  assert.equal(skillTagline(''), '');
  assert.equal(skillTagline('x'.repeat(200)).length, 138);
  assert.equal(skillDeveloper(communitySkill), 'acme');
  assert.equal(skillDeveloper({ ...communitySkill, author: 'Acme Inc' }), 'Acme Inc');
  assert.equal(skillDeveloper(officialSkill), null);
  assert.equal(skillSourceUrl({ url: 'https://skills.sh/acme/writer' }), 'https://skills.sh/acme/writer');
  assert.equal(skillSourceUrl({ url: 'javascript:alert(1)', installUrl: 'https://github.com/acme/skills' }), 'https://github.com/acme/skills');
  assert.equal(skillSourceUrl({ url: 'not a url' }), null);
});

test('installed chips follow the active category and open their Store listing', () => {
  const installedMcp: InstalledCatalogItem = { kind: 'installed-mcp', id: 'mcp:global:curated', display_name: 'curated', scope: 'global' };
  const curated: CatalogMcpItem = { kind: 'mcp-server', id: 'curated', server_id: 'curated', name: 'Curated', display_name: 'Curated' };
  const installed = [installedSkill, installedMcp];

  assert.deepEqual(installedForKind(installed, 'skills'), [installedSkill]);
  assert.deepEqual(installedForKind(installed, 'mcp'), [installedMcp]);
  assert.equal(catalogItemForInstalled(installedSkill, [officialSkill, communitySkill], []), officialSkill);
  assert.equal(catalogItemForInstalled(installedMcp, [], [curated]), curated);
  assert.equal(
    catalogItemForInstalled({ ...installedSkill, display_name: 'Unknown' }, [officialSkill], []),
    null,
  );
});

test('catalog failures are scoped to the active Store category', () => {
  const errors = {
    skills: 'skills.sh failed',
    mcp: 'MCP Registry failed',
    installed: 'installed state failed',
  };

  assert.deepEqual(catalogErrorsForSelection(errors, 'skills'), {
    skills: 'skills.sh failed',
    installed: 'installed state failed',
  });
  assert.deepEqual(catalogErrorsForSelection(errors, 'mcp'), {
    mcp: 'MCP Registry failed',
    installed: 'installed state failed',
  });
  assert.deepEqual(catalogErrorsForSelection({ installed: 'installed state failed' }, 'mcp'), {
    installed: 'installed state failed',
  });
});

test('successful installs appear immediately in the installed skill cache', () => {
  const installed = mergeInstalledSkills(
    [{ name: 'Existing', description: 'Existing skill', scope: 'global' }],
    { name: 'New skill', description: 'Newly installed', scope: 'workspace', source_path: '/repo/.cairnly/skills/new' },
  );

  assert.deepEqual(installed.map((skill) => skill.name), ['Existing', 'New skill']);
});
