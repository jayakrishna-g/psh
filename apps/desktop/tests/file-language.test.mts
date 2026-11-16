import assert from 'node:assert/strict';
import test from 'node:test';
import { getFiletypeFromFileName } from '@pierre/diffs';
import { fileNameForSyntaxHighlighting } from '../src/renderer/src/features/files/lib/file-language.ts';

test('special filenames retain syntax highlighting inside workspace directories', () => {
  const dockerfile = fileNameForSyntaxHighlighting('deploy/images/Dockerfile');
  const makefile = fileNameForSyntaxHighlighting('tools/build/Makefile');

  assert.equal(dockerfile, 'Dockerfile');
  assert.equal(makefile, 'Makefile');
  assert.equal(getFiletypeFromFileName(dockerfile), 'dockerfile');
  assert.equal(getFiletypeFromFileName(makefile), 'makefile');
});

test('filename extraction accepts Windows and root-level paths', () => {
  assert.equal(fileNameForSyntaxHighlighting('tools\\Dockerfile'), 'Dockerfile');
  assert.equal(fileNameForSyntaxHighlighting('Makefile'), 'Makefile');
});
