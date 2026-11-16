/**
 * The `/skill` typeahead trigger in the scheduled-task instructions field.
 *
 * The parser decides when the picker arms, so the cases that matter are the
 * ones where a slash is *not* a skill: paths, URLs and prose like "and/or".
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';


import {
  activeSkillQuery,
  filterSkills,
} from '../src/renderer/src/features/scheduled-tasks/lib/skill-token.ts';

/** Query at the end of `text` (caret parked at the end). */
const at = (text: string) => activeSkillQuery(text, text.length);

test('arms on a slash that opens a word', () => {
  assert.deepEqual(at('/'), { start: 0, query: '' });
  assert.deepEqual(at('/find'), { start: 0, query: 'find' });
  assert.deepEqual(at('Summarize then /rep'), { start: 15, query: 'rep' });
  assert.deepEqual(at('line one\n/rep'), { start: 9, query: 'rep' });
});

test('stays closed where a slash is not a skill', () => {
  assert.equal(at('and/or'), null, 'mid-word slash');
  assert.equal(at('C:/Users'), null, 'windows path');
  assert.equal(at('https://x.dev'), null, 'url');
  assert.equal(at('read ./notes'), null, 'relative path');
  assert.equal(at('no slash here'), null);
});

test('closes once the token ends', () => {
  assert.equal(at('/find-skills '), null, 'trailing space closes it');
  assert.equal(at('/find-skills and then go'), null);
  assert.equal(at('/find\nnext line'), null, 'newline closes it');
});

test('reads the token at the caret, not the end of the text', () => {
  const text = '/one and /two';
  assert.deepEqual(activeSkillQuery(text, 4), { start: 0, query: 'one' });
  assert.deepEqual(activeSkillQuery(text, 13), { start: 9, query: 'two' });
});

test('ranks name matches above description matches and caps the list', () => {
  const skill = (name: string, description = '') => ({
    name,
    description,
    source_path: null,
    scope: 'workspace' as const,
  });
  const skills = [
    skill('morning-digest', 'summarize reports'),
    skill('report-builder', 'builds things'),
    skill('unrelated', 'nothing here'),
  ];

  assert.deepEqual(
    filterSkills(skills, 'report').map((s) => s.name),
    ['report-builder', 'morning-digest'],
    'name match outranks a description-only match',
  );
  assert.deepEqual(
    filterSkills(skills, '').map((s) => s.name),
    ['morning-digest', 'report-builder', 'unrelated'],
    'an empty token lists everything',
  );
  assert.deepEqual(filterSkills(skills, 'nope'), []);
  assert.equal(filterSkills(skills, '', 2).length, 2, 'respects the cap');
});
