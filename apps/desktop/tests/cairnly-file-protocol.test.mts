/**
 * Unit tests for the pure helpers behind the `cairnly-file://` file-viewer
 * protocol: URL build/parse (security-sensitive — drives what bytes the
 * handler serves), MIME mapping, extension classification, and Range parsing.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCairnlyFileDocumentUrl,
  buildCairnlyFileUrl,
  parseHttpRange,
  parseCairnlyFileUrl,
  CairnlyFileUrlError,
} from '../src/shared/cairnly-file-url.ts';
import {
  classifyByExtension,
  mimeForPath,
} from '../src/main/services/filesystem/mime.ts';

test('cairnly-file URL: workspace scope round-trips arbitrary paths', () => {
  for (const path of [
    'src/app/main.ts',
    'docs/My File (1).pdf',
    'a b/c+d/é.png',
    'weird?name#with%chars.md',
    'with spaces.mp4',
  ]) {
    const url = buildCairnlyFileUrl({ kind: 'workspace', workspaceId: 'ws_ABC-123' }, path);
    const parsed = parseCairnlyFileUrl(url);
    assert.deepEqual(parsed.scope, { kind: 'workspace', workspaceId: 'ws_ABC-123' });
    assert.equal(parsed.path, path);
  }
});

test('cairnly-file URL: ssh-picker and local-picker scopes round-trip', () => {
  const ssh = parseCairnlyFileUrl(buildCairnlyFileUrl({ kind: 'ssh-picker', sessionId: 's-9' }, 'x/y.png'));
  assert.deepEqual(ssh.scope, { kind: 'ssh-picker', sessionId: 's-9' });
  assert.equal(ssh.path, 'x/y.png');

  const local = parseCairnlyFileUrl(buildCairnlyFileUrl({ kind: 'local-picker' }, '/abs/z.pdf'));
  assert.deepEqual(local.scope, { kind: 'local-picker' });
  assert.equal(local.path, '/abs/z.pdf');
});

test('cairnly-file document URL: HTML and relative assets stay workspace-scoped', () => {
  const workspaceId = 'ws_abcdef123456';
  const pageUrl = buildCairnlyFileDocumentUrl(workspaceId, 'reports/site/index.html');
  assert.equal(pageUrl, 'cairnly-file://ws_abcdef123456/reports/site/index.html');
  assert.deepEqual(parseCairnlyFileUrl(pageUrl), {
    scope: { kind: 'workspace', workspaceId },
    path: 'reports/site/index.html',
  });

  const assetUrl = new URL('../styles/main file.css', pageUrl).toString();
  assert.deepEqual(parseCairnlyFileUrl(assetUrl), {
    scope: { kind: 'workspace', workspaceId },
    path: 'reports/styles/main file.css',
  });
});

test('cairnly-file document URL: rejects non-runtime workspace ids', () => {
  assert.throws(
    () => buildCairnlyFileDocumentUrl('workspace with spaces', 'index.html'),
    CairnlyFileUrlError,
  );
  assert.throws(
    () => parseCairnlyFileUrl('cairnly-file://not-a-workspace/index.html'),
    CairnlyFileUrlError,
  );
});

test('cairnly-file URL: malformed / wrong-scheme / missing-path are rejected', () => {
  assert.throws(() => parseCairnlyFileUrl('not a url'), CairnlyFileUrlError);
  assert.throws(() => parseCairnlyFileUrl('https://example.com/?p=a'), CairnlyFileUrlError);
  assert.throws(() => parseCairnlyFileUrl('cairnly-file://w/?ws=x'), CairnlyFileUrlError); // no p
  assert.throws(() => parseCairnlyFileUrl('cairnly-file://w/?p=a'), CairnlyFileUrlError); // no scope
});

test('mimeForPath maps media + text, case-insensitively, else octet-stream', () => {
  assert.equal(mimeForPath('a.png'), 'image/png');
  assert.equal(mimeForPath('A.PNG'), 'image/png');
  assert.equal(mimeForPath('doc.pdf'), 'application/pdf');
  assert.equal(mimeForPath('r.md'), 'text/markdown');
  assert.equal(mimeForPath('page.htm'), 'text/html');
  assert.equal(mimeForPath('clip.mp4'), 'video/mp4');
  assert.equal(mimeForPath('song.mp3'), 'audio/mpeg');
  assert.equal(mimeForPath('data.csv'), 'text/csv');
  assert.equal(mimeForPath('book.xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(mimeForPath('legacy.xls'), 'application/vnd.ms-excel');
  assert.equal(mimeForPath('analysis.ods'), 'application/vnd.oasis.opendocument.spreadsheet');
  assert.equal(mimeForPath('notes.txt'), 'text/plain');
  assert.equal(mimeForPath('mystery.xyz'), 'application/octet-stream');
  assert.equal(mimeForPath('no-extension'), 'application/octet-stream');
});

test('classifyByExtension picks the viewer kind, undefined for non-media', () => {
  assert.equal(classifyByExtension('a.png')?.kind, 'image');
  assert.equal(classifyByExtension('a.pdf')?.kind, 'pdf');
  assert.equal(classifyByExtension('a.mp4')?.kind, 'video');
  assert.equal(classifyByExtension('a.mp3')?.kind, 'audio');
  assert.equal(classifyByExtension('a.md')?.kind, 'markdown');
  assert.equal(classifyByExtension('a.html')?.kind, 'html');
  assert.equal(classifyByExtension('a.htm')?.kind, 'html');
  assert.equal(classifyByExtension('a.pptx')?.kind, 'pptx');
  assert.equal(classifyByExtension('a.csv')?.kind, 'spreadsheet');
  assert.equal(classifyByExtension('a.xlsx')?.kind, 'spreadsheet');
  assert.equal(classifyByExtension('a.xlsm')?.kind, 'spreadsheet');
  assert.equal(classifyByExtension('a.ods')?.kind, 'spreadsheet');
  assert.equal(classifyByExtension('a.ts'), undefined);
  assert.equal(classifyByExtension('a.bin'), undefined);
});

test('parseHttpRange handles start-end, open-ended, suffix, and rejects junk', () => {
  assert.deepEqual(parseHttpRange('bytes=0-99'), { start: 0, end: 99 });
  assert.deepEqual(parseHttpRange('bytes=100-'), { start: 100 });
  assert.deepEqual(parseHttpRange('bytes=-100'), { suffix: 100 });
  assert.equal(parseHttpRange('bytes=10-5'), undefined); // end < start
  assert.equal(parseHttpRange('bytes=abc'), undefined);
  assert.equal(parseHttpRange('items=0-1'), undefined);
  assert.equal(parseHttpRange('bytes=-'), undefined);
  assert.equal(parseHttpRange(null), undefined);
  assert.equal(parseHttpRange(undefined), undefined);
});

test('cairnly-file URL: legacy Scratchpad URLs cannot become workspace reads', () => {
  assert.throws(
    () => parseCairnlyFileUrl('cairnly-file://w/?ws=ws_abcdef123456&sk=chat&sid=chat_12345678&sr=ref_abcdefgh&p=secret.txt'),
    CairnlyFileUrlError,
  );
});
