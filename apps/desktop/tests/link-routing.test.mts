/**
 * Unit tests for the markdown link-routing helpers. The path resolver is
 * security-sensitive (its output is handed to the file viewer), so the matrix
 * leans on traversal / outside-workspace / cross-platform cases.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isWebUrl,
  isOsHandledScheme,
  looksLikePath,
  toWorkspaceRelative,
} from '../src/renderer/src/features/chat/components/message-bubble/link-routing.ts';

const POSIX_ROOT = '/Users/me/project';
const WIN_ROOT = 'C:\\project';

test('isWebUrl: http/https only', () => {
  assert.equal(isWebUrl('http://example.com'), true);
  assert.equal(isWebUrl('https://example.com/a/b?c=1'), true);
  assert.equal(isWebUrl('mailto:a@b.com'), false);
  assert.equal(isWebUrl('file:///Users/me/project/x.ts'), false);
  assert.equal(isWebUrl('src/foo.ts'), false);
  assert.equal(isWebUrl(undefined), false);
  assert.equal(isWebUrl(''), false);
});

test('isOsHandledScheme: mailto/tel only', () => {
  assert.equal(isOsHandledScheme('mailto:a@b.com'), true);
  assert.equal(isOsHandledScheme('tel:+15551234'), true);
  assert.equal(isOsHandledScheme('http://example.com'), false);
  assert.equal(isOsHandledScheme('src/foo.ts'), false);
});

test('looksLikePath: file/abs/relative-with-separator', () => {
  assert.equal(looksLikePath('file:///Users/me/project/x.ts'), true);
  assert.equal(looksLikePath('/abs/path'), true);
  assert.equal(looksLikePath('./rel'), true);
  assert.equal(looksLikePath('../rel'), true);
  assert.equal(looksLikePath('~/x'), true);
  assert.equal(looksLikePath('C:\\x'), true);
  assert.equal(looksLikePath('src/foo.ts'), true);
  assert.equal(looksLikePath('https://example.com'), false); // has a scheme
  assert.equal(looksLikePath('bareword'), false); // no separator, no scheme
});

test('toWorkspaceRelative: relative paths', () => {
  assert.equal(toWorkspaceRelative('src/foo.ts', POSIX_ROOT), 'src/foo.ts');
  assert.equal(toWorkspaceRelative('./src/foo.ts', POSIX_ROOT), 'src/foo.ts');
  assert.equal(toWorkspaceRelative('package.json', POSIX_ROOT), 'package.json');
});

test('toWorkspaceRelative: rejects traversal', () => {
  assert.equal(toWorkspaceRelative('../secret', POSIX_ROOT), null);
  assert.equal(toWorkspaceRelative('a/../../secret', POSIX_ROOT), null);
});

test('toWorkspaceRelative: POSIX file:// inside workspace', () => {
  assert.equal(
    toWorkspaceRelative('file:///Users/me/project/src/foo.ts', POSIX_ROOT),
    'src/foo.ts',
  );
});

test('toWorkspaceRelative: POSIX absolute path inside workspace', () => {
  assert.equal(
    toWorkspaceRelative('/Users/me/project/src/foo.ts', POSIX_ROOT),
    'src/foo.ts',
  );
});

test('toWorkspaceRelative: workspace root itself → null', () => {
  assert.equal(toWorkspaceRelative('file:///Users/me/project', POSIX_ROOT), null);
  assert.equal(toWorkspaceRelative('file:///Users/me/project/', POSIX_ROOT), null);
  assert.equal(toWorkspaceRelative('/Users/me/project', POSIX_ROOT), null);
});

test('toWorkspaceRelative: absolute path outside workspace → null', () => {
  assert.equal(toWorkspaceRelative('/etc/passwd', POSIX_ROOT), null);
  assert.equal(toWorkspaceRelative('file:///etc/passwd', POSIX_ROOT), null);
  // A sibling that shares a name prefix must not slip through.
  assert.equal(toWorkspaceRelative('/Users/me/project-evil/x', POSIX_ROOT), null);
});

test('toWorkspaceRelative: Windows drive-letter file:// inside workspace (regression)', () => {
  assert.equal(
    toWorkspaceRelative('file:///C:/project/src/foo.ts', WIN_ROOT),
    'src/foo.ts',
  );
  // Windows absolute path with backslashes.
  assert.equal(
    toWorkspaceRelative('C:\\project\\src\\foo.ts', WIN_ROOT),
    'src/foo.ts',
  );
  // Outside the Windows workspace → null.
  assert.equal(toWorkspaceRelative('file:///C:/other/x.ts', WIN_ROOT), null);
});

test('toWorkspaceRelative: absolute path but unknown workspace root → null', () => {
  assert.equal(toWorkspaceRelative('/Users/me/project/src/foo.ts', null), null);
});

test('toWorkspaceRelative: non-file scheme → null', () => {
  assert.equal(toWorkspaceRelative('https://example.com', POSIX_ROOT), null);
  assert.equal(toWorkspaceRelative('vscode://file/x', POSIX_ROOT), null);
});

test('toWorkspaceRelative: anchors / query fragments → null', () => {
  assert.equal(toWorkspaceRelative('#section', POSIX_ROOT), null);
  assert.equal(toWorkspaceRelative('?q=1', POSIX_ROOT), null);
});

test('toWorkspaceRelative: url-encoded file path is decoded', () => {
  assert.equal(
    toWorkspaceRelative('file:///Users/me/project/src/my%20file.ts', POSIX_ROOT),
    'src/my file.ts',
  );
});

test('toWorkspaceRelative: url-encoded relative path is decoded (regression)', () => {
  // Browsers URL-encode the `href` attribute of `<a>` tags, so a relative
  // link with non-ASCII characters arrives encoded. The file lives on disk
  // with the decoded name. This reproduces the "文件缺失 / ENOENT" issue
  // reported when clicking a markdown link to a Chinese-named .md file.
  assert.equal(
    toWorkspaceRelative(
      '%E9%83%A8%E7%BD%B2Kimi-K3%E5%8F%8AB300%E9%83%A8%E7%BD%B2%E8%83%BD%E5%8A%9B%E6%80%BB%E7%BB%93.md',
      POSIX_ROOT,
    ),
    '部署Kimi-K3及B300部署能力总结.md',
  );
  // Spaces and other ASCII-safe encoded chars in a relative path.
  assert.equal(
    toWorkspaceRelative('docs/my%20report.md', POSIX_ROOT),
    'docs/my report.md',
  );
});

test('toWorkspaceRelative: malformed url-encoding in relative path → null', () => {
  // A lone "%" that is not a valid escape sequence must not throw or
  // produce a garbage path; it should be rejected.
  assert.equal(toWorkspaceRelative('bad/%E.md', POSIX_ROOT), null);
  assert.equal(toWorkspaceRelative('bad/%ZZ.md', POSIX_ROOT), null);
});

test('inline code reads as a file only when it has a path shape', async () => {
  const { inlineCodeFileRef } = await import('../src/renderer/src/features/chat/components/message-bubble/link-routing.ts');
  assert.deepEqual(inlineCodeFileRef('cli.py:3812'), { path: 'cli.py', line: 3812 });
  assert.deepEqual(inlineCodeFileRef('.codex/config.toml:5:2'), { path: '.codex/config.toml', line: 5, column: 2 });
  assert.deepEqual(inlineCodeFileRef('local_runtime/cli.py'), { path: 'local_runtime/cli.py' });
  assert.deepEqual(inlineCodeFileRef('./scripts/dev.sh'), { path: './scripts/dev.sh' });
  for (const plain of ['cli.py', 'npm test', 'localhost:3000', 'example.com/x', 'v1.2.3', 'src/', 'feat/runtime-config', '56396f681', 'https://a.dev/b.ts', 'a/node-1.2']) {
    assert.equal(inlineCodeFileRef(plain), null, plain);
  }
});

test('a named file is the indexed file it ends, never a guess', async () => {
  const { findIndexedFile } = await import('../src/renderer/src/features/chat/components/message-bubble/link-routing.ts');
  const paths = ['local_runtime/cli.py', 'tests/cli/test_runtime_cli.py', 'a/index.ts', 'b/index.ts'];
  assert.equal(findIndexedFile('local_runtime/cli.py', paths), 'local_runtime/cli.py');
  assert.equal(findIndexedFile('cli.py', paths), 'local_runtime/cli.py');
  assert.equal(findIndexedFile('index.ts', paths), null, 'two candidates are ambiguous');
  assert.equal(findIndexedFile('missing.py', paths), null);
});

test('findIndexedFile matches whole path segments and answers the same for a reused index', async () => {
  const { findIndexedFile } = await import('../src/renderer/src/features/chat/components/message-bubble/link-routing.ts');
  const paths = ['src/a/index.ts', 'src/b/index.ts', 'docs/README.md', 'notREADME.md'];
  assert.equal(findIndexedFile('a/index.ts', paths), 'src/a/index.ts');
  assert.equal(findIndexedFile('README.md', paths), 'docs/README.md', 'notREADME.md is a different file name');
  assert.equal(findIndexedFile('c/index.ts', paths), null);
  // The second call reuses the lookup built for this array.
  assert.equal(findIndexedFile('b/index.ts', paths), 'src/b/index.ts');
  assert.equal(findIndexedFile('index.ts', paths), null);
});
