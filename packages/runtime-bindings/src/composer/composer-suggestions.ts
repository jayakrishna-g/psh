import type { SkillInfo } from '../core/types.js';

export type RuntimeSkillSlashSuggestion = {
  label: string;
  value: string;
  description?: string;
  keepOpen: true;
  kind: 'skill';
  scope?: SkillInfo['scope'];
};

function skillDescription(skill: SkillInfo): string {
  const scope = skill.scope && skill.scope !== 'unknown' ? `[${skill.scope}] ` : '';
  return `${scope}${skill.description ?? 'Installed runtime skill'}`;
}

function normalizeSlashQuery(input: string): string | null {
  if (!input.startsWith('/') || input.includes('\n')) return null;
  return input.slice(1).trim().toLowerCase();
}

export function buildRuntimeSkillSlashSuggestions(
  input: string,
  skills: readonly SkillInfo[],
  limit = 50,
): RuntimeSkillSlashSuggestion[] {
  const query = normalizeSlashQuery(input);
  if (query == null) return [];

  return skills
    .filter((skill) => {
      if (!query) return true;
      const description = skill.description ?? '';
      return skill.name.toLowerCase().includes(query) ||
        description.toLowerCase().includes(query);
    })
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((skill) => ({
      label: `/${skill.name}`,
      value: `/${skill.name} `,
      description: skillDescription(skill),
      keepOpen: true,
      kind: 'skill',
      scope: skill.scope,
    }));
}

export function isInstalledSkillSlash(
  input: string,
  skills: readonly SkillInfo[],
): boolean {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return false;
  const [name] = trimmed.slice(1).split(/\s+/, 1);
  return Boolean(name && skills.some((skill) => skill.name === name));
}
