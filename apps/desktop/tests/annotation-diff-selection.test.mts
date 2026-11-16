import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseAnnotationDiff,
  selectedDiffText,
} from '../src/renderer/src/features/chat/annotations/diff-selection.ts';

const PATCH = [
  'diff --git a/answer.ts b/answer.ts',
  '--- a/answer.ts',
  '+++ b/answer.ts',
  '@@ -1,2 +1,2 @@',
  ' const one = 1;',
  '-const two = 2;',
  '+const two = 3;',
  '',
].join('\n');

test('diff annotation preserves exact source line endings on either side', () => {
  const file = parseAnnotationDiff(PATCH)!;
  assert.equal(
    selectedDiffText(file, 'additions', 1, 2),
    'const one = 1;\nconst two = 3;\n',
  );
  assert.equal(
    selectedDiffText(file, 'deletions', 1, 2),
    'const one = 1;\nconst two = 2;\n',
  );
});

test('diff annotation does not invent a final newline', () => {
  const file = parseAnnotationDiff(`${PATCH}\\ No newline at end of file\n`)!;
  assert.equal(
    selectedDiffText(file, 'additions', 1, 2),
    'const one = 1;\nconst two = 3;',
  );
});

test('diff annotation uses hunk source offsets instead of absolute file indexes', () => {
  const patch = PATCH.replace('@@ -1,2 +1,2 @@', '@@ -10,2 +12,2 @@');
  const file = parseAnnotationDiff(patch)!;
  assert.equal(
    selectedDiffText(file, 'additions', 12, 13),
    'const one = 1;\nconst two = 3;\n',
  );
  assert.equal(
    selectedDiffText(file, 'deletions', 10, 11),
    'const one = 1;\nconst two = 2;\n',
  );
});
