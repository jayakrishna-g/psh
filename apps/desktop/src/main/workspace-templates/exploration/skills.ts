import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runtimeJson } from 'cairnly-runtime-bindings/node';

export const WORKSPACE_TEMPLATE_SKILLS_MANIFEST_PATH = '.cairnly/skills.json';

export type WorkspaceTemplateSkillRuntimeSource = 'yaml' | 'aif' | 'community';

export type WorkspaceTemplateSkillReference = {
  runtimeSource: WorkspaceTemplateSkillRuntimeSource;
  item_id: string;
  display_name?: string;
  /** Marketplace-reviewed skill id; installed first, legacy fields are the fallback. */
  reviewed_skill_id?: string;
};

export type WorkspaceTemplateSkillsManifest = {
  skills: WorkspaceTemplateSkillReference[];
};

export type WorkspaceTemplateSkillInstallResult = {
  attempted: number;
  installed: number;
  failures: Array<{
    item_id: string;
    error: string;
  }>;
  /** Display names of skills the Marketplace doesn't offer (not approved, delisted). */
  unavailable: string[];
  /** Display names of skills this Cairnly is too old to install (``client_upgrade_required``). */
  upgradeRequired: string[];
};

/** Same as the Store's: installs reply once the skill is verified and in place. */
export const SKILL_INSTALL_TIMEOUT_MS = 120_000;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

type RuntimeJson = (
  runtimeUrl: string,
  path: string,
  options?: { method?: string; body?: unknown; timeout?: number },
) => Promise<unknown>;

const VALID_RUNTIME_SOURCES = new Set<WorkspaceTemplateSkillRuntimeSource>(['yaml', 'aif', 'community']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function skillFolderName(skill: WorkspaceTemplateSkillReference): string {
  const raw = skill.display_name
    ?? skill.item_id.split('/').pop()?.split('@').pop()
    ?? skill.item_id;
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!slug) {
    throw new Error(`Skill install entry has no usable display_name: ${skill.item_id}`);
  }
  return slug;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function stripGitSuffix(value: string): string {
  return value.endsWith('.git') ? value.slice(0, -4) : value;
}

function decodePathPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safePathParts(parts: string[]): string[] {
  return parts
    .map((part) => decodePathPart(part.trim()))
    .filter((part) => part.length > 0 && part !== '.' && part !== '..');
}

function parseGithubSource(rawSource: string, index: number): { repo: string; skillPath?: string } {
  const source = rawSource.trim();
  const sshMatch = source.match(/^git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/);
  if (sshMatch) {
    return { repo: `${sshMatch[1]}/${stripGitSuffix(sshMatch[2])}` };
  }

  try {
    const url = new URL(source);
    const host = url.hostname.toLowerCase();
    const parts = safePathParts(url.pathname.split('/'));

    if (host === 'github.com') {
      const [owner, repoWithSuffix, marker, _branch, ...pathParts] = parts;
      if (!owner || !repoWithSuffix) {
        throw new Error(`Workspace template skill at index ${index} has invalid GitHub source URL.`);
      }
      const repo = `${owner}/${stripGitSuffix(repoWithSuffix)}`;
      if ((marker === 'tree' || marker === 'blob') && pathParts.length > 0) {
        const skillPath = marker === 'blob' && pathParts.at(-1) === 'SKILL.md'
          ? pathParts.slice(0, -1).join('/')
          : pathParts.join('/');
        return skillPath ? { repo, skillPath } : { repo };
      }
      return { repo };
    }

    if (host === 'raw.githubusercontent.com') {
      const [owner, repoWithSuffix, _branch, ...pathParts] = parts;
      if (!owner || !repoWithSuffix) {
        throw new Error(`Workspace template skill at index ${index} has invalid raw GitHub source URL.`);
      }
      const skillPath = pathParts.at(-1) === 'SKILL.md'
        ? pathParts.slice(0, -1).join('/')
        : pathParts.join('/');
      return {
        repo: `${owner}/${stripGitSuffix(repoWithSuffix)}`,
        ...(skillPath ? { skillPath } : {}),
      };
    }
  } catch (error) {
    if (source.includes('://')) {
      throw error;
    }
  }

  const parts = safePathParts(source.split('/'));
  if (parts.length < 2) {
    throw new Error(`Workspace template skill at index ${index} has invalid source.`);
  }
  const [owner, repoWithSuffix, ...pathParts] = parts;
  const skillPath = pathParts.join('/');
  return {
    repo: `${owner}/${stripGitSuffix(repoWithSuffix)}`,
    ...(skillPath ? { skillPath } : {}),
  };
}

function parseRuntimeSource(
  raw: unknown,
  fallback: WorkspaceTemplateSkillRuntimeSource,
  index: number,
): WorkspaceTemplateSkillRuntimeSource {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (!VALID_RUNTIME_SOURCES.has(raw as WorkspaceTemplateSkillRuntimeSource)) {
    throw new Error(`Workspace template skill at index ${index} has unsupported skill install source.`);
  }
  return raw as WorkspaceTemplateSkillRuntimeSource;
}

function referenceFromSkillsShEntry(
  entry: Record<string, unknown>,
  index: number,
): WorkspaceTemplateSkillReference | null {
  const repoSource = optionalString(entry, 'source');
  if (!repoSource || VALID_RUNTIME_SOURCES.has(repoSource as WorkspaceTemplateSkillRuntimeSource)) {
    return null;
  }
  const parsedSource = parseGithubSource(repoSource, index);
  const skillId = optionalString(entry, 'skillId')
    ?? optionalString(entry, 'slug')
    ?? parsedSource.skillPath?.split('/').at(-1)
    ?? parsedSource.repo.split('/').at(-1);
  if (!skillId) {
    throw new Error(`Workspace template skill at index ${index} needs skillId or a source URL with a skill path.`);
  }

  const runtimeSource = parseRuntimeSource(
    entry.runtimeSource
      ?? entry.runtime_source
      ?? entry.catalog
      ?? entry.provider
      ?? entry.installSource
      ?? entry.install_source,
    'community',
    index,
  );
  const explicitItemId = optionalString(entry, 'itemId')
    ?? optionalString(entry, 'item_id')
    ?? optionalString(entry, 'id');
  const itemId = explicitItemId
    ?? (
      runtimeSource === 'yaml'
        ? `${parsedSource.repo}@${skillId}`
        : `${parsedSource.repo}/${parsedSource.skillPath ?? skillId}`
    );
  const displayName = optionalString(entry, 'displayName')
    ?? optionalString(entry, 'display_name')
    ?? optionalString(entry, 'name')
    ?? skillId;

  const reviewedSkillId = optionalString(entry, 'reviewedSkillId') ?? optionalString(entry, 'reviewed_skill_id');
  return {
    runtimeSource,
    item_id: itemId,
    display_name: displayName,
    ...(reviewedSkillId ? { reviewed_skill_id: reviewedSkillId } : {}),
  };
}

function referenceFromInstallEntry(
  entry: Record<string, unknown>,
  index: number,
): WorkspaceTemplateSkillReference {
  const runtimeSource = parseRuntimeSource(
    entry.runtimeSource
      ?? entry.runtime_source
      ?? entry.catalog
      ?? entry.source
      ?? entry.provider
      ?? entry.installSource
      ?? entry.install_source,
    'community',
    index,
  );
  const itemId = optionalString(entry, 'itemId') ?? optionalString(entry, 'item_id');
  if (!itemId) {
    throw new Error(`Workspace template skill at index ${index} needs itemId.`);
  }
  const displayName = optionalString(entry, 'displayName') ?? optionalString(entry, 'display_name');
  const reviewedSkillId = optionalString(entry, 'reviewedSkillId') ?? optionalString(entry, 'reviewed_skill_id');
  return {
    runtimeSource,
    item_id: itemId,
    ...(displayName ? { display_name: displayName } : {}),
    ...(reviewedSkillId ? { reviewed_skill_id: reviewedSkillId } : {}),
  };
}

export function parseWorkspaceTemplateSkillsManifest(
  content: string,
): WorkspaceTemplateSkillsManifest {
  const parsed = JSON.parse(content) as unknown;
  if (!isRecord(parsed) || !Array.isArray(parsed.skills)) {
    throw new Error('Workspace template skills manifest must contain a skills array.');
  }

  const skills = parsed.skills.map((entry, index): WorkspaceTemplateSkillReference => {
    if (!isRecord(entry)) {
      throw new Error(`Workspace template skill at index ${index} must be an object.`);
    }
    return referenceFromSkillsShEntry(entry, index) ?? referenceFromInstallEntry(entry, index);
  });

  return { skills };
}

export async function readWorkspaceTemplateSkillsManifest(
  workspaceRoot: string,
): Promise<WorkspaceTemplateSkillsManifest | null> {
  try {
    const content = await readFile(join(workspaceRoot, WORKSPACE_TEMPLATE_SKILLS_MANIFEST_PATH), 'utf8');
    return parseWorkspaceTemplateSkillsManifest(content);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ENOENT'
    ) {
      return null;
    }
    throw error;
  }
}

export async function installWorkspaceTemplateSkills({
  runtimeUrl,
  workspaceId,
  workspaceRoot,
  install = runtimeJson,
}: {
  runtimeUrl: string;
  workspaceId: string;
  workspaceRoot: string;
  install?: RuntimeJson;
}): Promise<WorkspaceTemplateSkillInstallResult> {
  const manifest = await readWorkspaceTemplateSkillsManifest(workspaceRoot);
  if (!manifest || manifest.skills.length === 0) {
    return { attempted: 0, installed: 0, failures: [], unavailable: [], upgradeRequired: [] };
  }

  const common = { target: 'workspace', workspace_id: workspaceId, workspace_root: workspaceRoot };
  const installLegacy = (skill: WorkspaceTemplateSkillReference) => install(runtimeUrl, '/api/skills/install', {
    method: 'POST',
    timeout: SKILL_INSTALL_TIMEOUT_MS,
    body: { source: skill.runtimeSource, item_id: skill.item_id, display_name: skillFolderName(skill), ...common },
  });
  const installOne = async (skill: WorkspaceTemplateSkillReference) => {
    if (!skill.reviewed_skill_id) return installLegacy(skill);
    try {
      return await install(runtimeUrl, '/api/skills/install', {
        method: 'POST',
        timeout: SKILL_INSTALL_TIMEOUT_MS,
        body: { skill_id: skill.reviewed_skill_id, display_name: skill.display_name ?? skillFolderName(skill), ...common },
      });
    } catch (error) {
      // Until a skill is approved in the Marketplace, keep the template working
      // through its legacy entry; once the gate flips that path refuses too.
      if (errorCode(error) !== 'skill_not_available') throw error;
      return installLegacy(skill);
    }
  };

  const results = await Promise.allSettled(manifest.skills.map(installOne));

  const failures = results.flatMap((result, index) => {
    if (result.status === 'fulfilled') return [];
    const error = result.reason instanceof Error ? result.reason.message : String(result.reason);
    return [{ item_id: manifest.skills[index].item_id, error }];
  });
  const namesWithCode = (code: string) => results.flatMap((result, index) =>
    result.status === 'rejected' && errorCode(result.reason) === code
      ? [manifest.skills[index].display_name ?? skillFolderName(manifest.skills[index])]
      : [],
  );

  return {
    attempted: manifest.skills.length,
    installed: results.length - failures.length,
    failures,
    unavailable: namesWithCode('skill_not_available'),
    // The skill is offered, but only to newer clients: the user should update
    // Cairnly, not read it as missing.
    upgradeRequired: namesWithCode('client_upgrade_required'),
  };
}
