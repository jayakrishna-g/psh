/**
 * Unit tests for the pure helpers behind the `zod-file://` file-viewer
 * protocol: URL build/parse (security-sensitive — drives what bytes the
 * handler serves), MIME mapping, extension classification, and Range parsing.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildZodFileDocumentUrl,
  buildZodFileUrl,
  parseHttpRange,
  parseZodFileUrl,
  ZodFileUrlError,
} from '../src/shared/zod-file-url.ts';
import {
  classifyByExtension,
  mimeForPath,
} from '../src/main/services/filesystem/mime.ts';

test('zod-file URL: workspace scope round-trips arbitrary paths', () => {
  for (const path of [
    'src/app/main.ts',
    'docs/My File (1).pdf',
    'a b/c+d/é.png',
    'weird?name#with%chars.md',
    'with spaces.mp4',
  ]) {
    const url = buildZodFileUrl({ kind: 'workspace', workspaceId: 'ws_ABC-123' }, path);
    const parsed = parseZodFileUrl(url);
    assert.deepEqual(parsed.scope, { kind: 'workspace', workspaceId: 'ws_ABC-123' });
    assert.equal(parsed.path, path);
  }
});

test('zod-file URL: ssh-picker and local-picker scopes round-trip', () => {
  const ssh = parseZodFileUrl(buildZodFileUrl({ kind: 'ssh-picker', sessionId: 's-9' }, 'x/y.png'));
  assert.deepEqual(ssh.scope, { kind: 'ssh-picker', sessionId: 's-9' });
  assert.equal(ssh.path, 'x/y.png');

  const local = parseZodFileUrl(buildZodFileUrl({ kind: 'local-picker' }, '/abs/z.pdf'));
  assert.deepEqual(local.scope, { kind: 'local-picker' });
  assert.equal(local.path, '/abs/z.pdf');
});

test('zod-file document URL: HTML and relative assets stay workspace-scoped', () => {
  const workspaceId = 'ws_abcdef123456';
  const pageUrl = buildZodFileDocumentUrl(workspaceId, 'reports/site/index.html');
  assert.equal(pageUrl, 'zod-file://ws_abcdef123456/reports/site/index.html');
  assert.deepEqual(parseZodFileUrl(pageUrl), {
    scope: { kind: 'workspace', workspaceId },
    path: 'reports/site/index.html',
  });

  const assetUrl = new URL('../styles/main file.css', pageUrl).toString();
  assert.deepEqual(parseZodFileUrl(assetUrl), {
    scope: { kind: 'workspace', workspaceId },
    path: 'reports/styles/main file.css',
  });
});

test('zod-file document URL: rejects non-runtime workspace ids', () => {
  assert.throws(
    () => buildZodFileDocumentUrl('workspace with spaces', 'index.html'),
    ZodFileUrlError,
  );
  assert.throws(
    () => parseZodFileUrl('zod-file://not-a-workspace/index.html'),
    ZodFileUrlError,
  );
});

test('zod-file URL: malformed / wrong-scheme / missing-path are rejected', () => {
  assert.throws(() => parseZodFileUrl('not a url'), ZodFileUrlError);
  assert.throws(() => parseZodFileUrl('https://example.com/?p=a'), ZodFileUrlError);
  assert.throws(() => parseZodFileUrl('zod-file://w/?ws=x'), ZodFileUrlError); // no p
  assert.throws(() => parseZodFileUrl('zod-file://w/?p=a'), ZodFileUrlError); // no scope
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

test('zod-file URL: legacy Scratchpad URLs cannot become workspace reads', () => {
  assert.throws(
    () => parseZodFileUrl('zod-file://w/?ws=ws_abcdef123456&sk=chat&sid=chat_12345678&sr=ref_abcdefgh&p=secret.txt'),
    ZodFileUrlError,
  );
});
