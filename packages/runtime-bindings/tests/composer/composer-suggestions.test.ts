import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRuntimeSkillSlashSuggestions,
  isInstalledSkillSlash,
} from '../../src/composer/composer-suggestions.js';

const SKILLS = [
  {
    name: 'writer',
    description: 'Draft project docs',
    source_path: '/workspace/.cairnly/skills/writer',
    scope: 'workspace' as const,
  },
  {
    name: 'reviewer',
    description: 'Review code changes',
    source_path: '/Users/me/.cairnly/skills/reviewer',
    scope: 'global' as const,
  },
  {
    name: 'find-skills',
    description: 'Discover agent skills',
    source_path: '/runtime/_bundled_data/skills/find-skills',
    scope: 'default' as const,
  },
];

test('runtime skill slash suggestions expose installed skills as literal slash prompts', () => {
  assert.deepEqual(
    buildRuntimeSkillSlashSuggestions('/wri', SKILLS),
    [
      {
        label: '/writer',
        value: '/writer ',
        description: '[workspace] Draft project docs',
        keepOpen: true,
        kind: 'skill',
        scope: 'workspace',
      },
    ],
  );
  assert.deepEqual(
    buildRuntimeSkillSlashSuggestions('/code', SKILLS).map((suggestion) => suggestion.value),
    ['/reviewer '],
  );
  assert.deepEqual(
    buildRuntimeSkillSlashSuggestions('/find', SKILLS),
    [
      {
        label: '/find-skills',
        value: '/find-skills ',
        description: '[default] Discover agent skills',
        keepOpen: true,
        kind: 'skill',
        scope: 'default',
      },
    ],
  );
  assert.deepEqual(buildRuntimeSkillSlashSuggestions('hello', SKILLS), []);
  assert.deepEqual(buildRuntimeSkillSlashSuggestions('/writer\nsecond', SKILLS), []);
});

test('isInstalledSkillSlash recognizes exact installed skill command tokens', () => {
  assert.equal(isInstalledSkillSlash('/writer', SKILLS), true);
  assert.equal(isInstalledSkillSlash('/writer draft docs', SKILLS), true);
  assert.equal(isInstalledSkillSlash('/unknown draft docs', SKILLS), false);
  assert.equal(isInstalledSkillSlash('writer draft docs', SKILLS), false);
});
