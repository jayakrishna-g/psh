import assert from 'node:assert/strict';
import test from 'node:test';

import {
  catalogSkillInstalledKeys,
  normalizeStoreSkill,
  type StoreSkill,
} from '../src/renderer/src/features/marketplace/lib/catalog.ts';
import { skillDeveloper, skillSourceUrl } from '../src/renderer/src/features/marketplace/lib/store.ts';

/** A skills.sh row as the runtime's /api/store/community/skills returns it. */
function skillsShRow(source: string, skillId: string, extra: Partial<StoreSkill> = {}): StoreSkill {
  const itemId = `${source}/${skillId}`;
  return {
    catalog_id: `skills.sh:${itemId}`,
    skill_id: itemId,
    item_id: itemId,
    display_name: skillId,
    author: source.split('/', 1)[0],
    install_source: 'community',
    store_type: 'community',
    installs: 1200,
    verified: false,
    url: `https://skills.sh/${itemId}`,
    installUrl: `https://github.com/${source}`,
    sourceType: 'github',
    ...extra,
  };
}

test('a skills.sh skill on GitHub is an installable community skill', () => {
  const item = normalizeStoreSkill(skillsShRow('vercel-labs/agent-skills', 'react-best-practices'));

  assert.equal(item.id, 'skills.sh:vercel-labs/agent-skills/react-best-practices');
  assert.equal(item.source, 'community');
  assert.equal(item.item_id, 'vercel-labs/agent-skills/react-best-practices');
  assert.equal(item.installable, true);
  assert.equal(item.is_official, false);
  assert.equal(item.installs, 1200);
  assert.equal(skillDeveloper(item), 'vercel-labs');
  assert.equal(skillSourceUrl(item), 'https://skills.sh/vercel-labs/agent-skills/react-best-practices');
  assert.ok(catalogSkillInstalledKeys(item).includes('react-best-practices'));
});

test('skills.sh official publishers come through as verified', () => {
  const item = normalizeStoreSkill(skillsShRow('anthropics/skills', 'pdf', { verified: true }));

  assert.equal(item.verified, true);
});

test('a skills.sh source that is not a GitHub repository is listed but not installable', () => {
  const item = normalizeStoreSkill(skillsShRow('example.sh', 'helper', { installUrl: null, sourceType: null }));

  assert.equal(item.item_id, 'example.sh/helper');
  assert.equal(item.installable, false);
});
