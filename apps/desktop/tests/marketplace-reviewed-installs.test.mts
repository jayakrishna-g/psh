import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { normalizeStoreSkill, type CatalogSkillItem } from '../src/renderer/src/features/marketplace/lib/catalog.ts';
import {
  installedSkillUpdate,
  reviewedInstallState,
  takenInEveryLocation,
  type InstalledRevisions,
} from '../src/renderer/src/features/marketplace/lib/store.ts';

const reviewed: CatalogSkillItem = normalizeStoreSkill({
  skill_id: 'anthropics-skills/pdf',
  display_name: 'PDF tools',
  install_source: 'community',
  item_id: 'anthropics/skills/skills/pdf',
  store_type: 'in_house',
  reviewed: true,
  revision_id: 'rev_2',
  install_name: 'pdf',
  approved_at: '2026-10-05T12:00:00+00:00',
});

function revisions(entry: Partial<InstalledRevisions['global'][string]> | null, scope: 'global' | 'workspace' = 'global'): InstalledRevisions {
  const lock = entry ? { pdf: { skill_id: 'anthropics-skills/pdf', ...entry } } : {};
  return scope === 'global' ? { global: lock, workspace: {} } : { global: {}, workspace: lock };
}

test('reviewed Store rows carry the skill, approved revision and folder name', () => {
  assert.deepEqual(reviewed.reviewed, {
    skill_id: 'anthropics-skills/pdf',
    revision_id: 'rev_2',
    install_name: 'pdf',
    approved_at: '2026-10-05T12:00:00+00:00',
  });
  assert.equal(reviewed.installable, true);
  assert.equal(normalizeStoreSkill({ skill_id: 'x', display_name: 'x' }).reviewed, undefined);
});

test('the lock file decides installed, update and different version', () => {
  assert.deepEqual(reviewedInstallState(reviewed, revisions({ revision_id: 'rev_2' })), { kind: 'installed', scope: 'global' });
  assert.deepEqual(
    reviewedInstallState(reviewed, revisions({ revision_id: 'rev_1', installed_at: '2026-10-01T00:00:00Z' }, 'workspace')),
    { kind: 'update_available', scope: 'workspace' },
  );
  // Installed after the approval it no longer matches: an admin rolled back.
  assert.deepEqual(
    reviewedInstallState(reviewed, revisions({ revision_id: 'rev_3', installed_at: '2026-10-06T00:00:00Z' })),
    { kind: 'different_version', scope: 'global' },
  );
});

test('a same-named copy no skill owns can be replaced with the approved version', () => {
  const installed = [{ kind: 'installed-skill' as const, display_name: 'pdf', source_path: '/ws/.cairnly/skills/pdf/SKILL.md', scope: 'workspace' }];
  assert.deepEqual(reviewedInstallState(reviewed, revisions(null), installed), { kind: 'unverified', scope: 'workspace' });
  // Not installed anywhere: free to install.
  assert.equal(reviewedInstallState(reviewed, revisions(null), []), null);
  assert.equal(reviewedInstallState(reviewed, undefined, installed), null);
});

test('a folder the lock file gives to another skill is taken, never "installed"', () => {
  const other: InstalledRevisions = { global: { pdf: { skill_id: 'someone-else/pdf', revision_id: 'r' } }, workspace: {} };
  const installed = [{ kind: 'installed-skill' as const, display_name: 'pdf', source_path: '/g/skills/pdf', scope: 'global' }];
  assert.deepEqual(reviewedInstallState(reviewed, other, installed), { kind: 'taken', scopes: ['global'] });
  const legacy = normalizeStoreSkill({ skill_id: 'x', display_name: 'pdf', item_id: 'o/r@pdf' });
  assert.equal(reviewedInstallState(legacy, revisions({ revision_id: 'rev_2' })), null);
});

test('with a copy in Global and one in the project, the project copy decides the state', () => {
  // Phase 3 validation step 3. The project copy is the one the agent loads,
  // so an outdated project copy shows "Update" even when Global is current.
  const both: InstalledRevisions = {
    global: { pdf: { skill_id: 'anthropics-skills/pdf', revision_id: 'rev_2' } },
    workspace: { pdf: { skill_id: 'anthropics-skills/pdf', revision_id: 'rev_1', installed_at: '2026-10-01T00:00:00Z' } },
  };
  assert.deepEqual(reviewedInstallState(reviewed, both), { kind: 'update_available', scope: 'workspace' });
  both.workspace.pdf.revision_id = 'rev_2';
  assert.deepEqual(reviewedInstallState(reviewed, both), { kind: 'installed', scope: 'workspace' });
});

test('a taken name blocks Install only when every offered location is taken', () => {
  const globalTaken = reviewedInstallState(reviewed, { global: { pdf: { skill_id: 'x/pdf', revision_id: 'r' } }, workspace: {} });
  // With a project selected, the project is still free: the dialog offers it.
  assert.equal(takenInEveryLocation(globalTaken, true), false);
  // Without a project, Global is the only choice.
  assert.equal(takenInEveryLocation(globalTaken, false), true);
  const bothTaken = reviewedInstallState(reviewed, {
    global: { pdf: { skill_id: 'x/pdf', revision_id: 'r' } },
    workspace: { pdf: { skill_id: 'y/pdf', revision_id: 'r' } },
  });
  assert.deepEqual(bothTaken, { kind: 'taken', scopes: ['workspace', 'global'] });
  assert.equal(takenInEveryLocation(bothTaken, true), true);
  assert.equal(takenInEveryLocation(null, true), false);
});

test('an installed row shows Update for the copy in its own location', () => {
  // The SKILL.md name differs from the folder: rows match by lock entry (skill_id + folder), not by name.
  const row = { kind: 'installed-skill' as const, display_name: 'pdf-tools', source_path: '/g/skills/pdf/SKILL.md', scope: 'global' };
  const both: InstalledRevisions = {
    global: { pdf: { skill_id: 'anthropics-skills/pdf', revision_id: 'rev_1', installed_at: '2026-10-01T00:00:00Z' } },
    workspace: { pdf: { skill_id: 'anthropics-skills/pdf', revision_id: 'rev_2' } },
  };
  assert.deepEqual(installedSkillUpdate(row, [reviewed], both), { item: reviewed, kind: 'update_available', scope: 'global' });
  // The project copy is current, so its row has no update even though Global does.
  assert.equal(installedSkillUpdate({ ...row, source_path: '/ws/.cairnly/skills/pdf/SKILL.md', scope: 'workspace' }, [reviewed], both), null);
  both.global.pdf = { skill_id: 'anthropics-skills/pdf', revision_id: 'rev_3', installed_at: '2026-10-06T00:00:00Z' };
  assert.equal(installedSkillUpdate(row, [reviewed], both)?.kind, 'different_version');
});

test('installed rows without a matching reviewed lock entry never show Update', () => {
  const row = { kind: 'installed-skill' as const, display_name: 'pdf', source_path: '/g/skills/pdf/SKILL.md', scope: 'global' };
  // A row named "pdf" in another folder never borrows the pdf folder's lock entry.
  assert.equal(
    installedSkillUpdate({ ...row, source_path: '/g/skills/pdf-fork/SKILL.md' }, [reviewed], revisions({ revision_id: 'rev_1' })),
    null,
  );
  // Another skill owns the folder, or nothing does, or the catalog hasn't loaded it.
  assert.equal(installedSkillUpdate(row, [reviewed], { global: { pdf: { skill_id: 'x/pdf', revision_id: 'r' } }, workspace: {} }), null);
  assert.equal(installedSkillUpdate(row, [reviewed], revisions(null)), null);
  assert.equal(installedSkillUpdate(row, [], revisions({ revision_id: 'rev_1' })), null);
  assert.equal(installedSkillUpdate({ ...row, scope: 'default' }, [reviewed], revisions({ revision_id: 'rev_1' })), null);
  assert.equal(installedSkillUpdate({ ...row, kind: 'installed-mcp' }, [reviewed], revisions({ revision_id: 'rev_1' })), null);
});

test('Store strings for updates, taken names and the cache banner exist in en and zh-CN', () => {
  for (const locale of ['en', 'zh-CN']) {
    const strings = JSON.parse(readFileSync(
      new URL(`../../../packages/localization/renderer/${locale}/marketplace.json`, import.meta.url),
      'utf8',
    )) as Record<string, string>;
    for (const key of ['install_name_taken', 'installed_updates_count_one', 'installed_updates_count_other', 'row_recommended']) {
      assert.ok(strings[key], `${locale} ${key}`);
    }
    assert.match(strings.install_name_taken, /\{\{name\}\}/);
    // C: the local Space isn't named ("Could not refresh This computer"); remote Spaces are.
    assert.doesNotMatch(strings.catalog_cache_refresh_failed_local, /\{\{name\}\}/);
    assert.match(strings.catalog_cache_refresh_failed, /\{\{name\}\}/);
  }
});
