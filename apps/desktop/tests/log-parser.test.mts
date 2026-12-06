import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  countLogLevels,
  entryText,
  filterLogEntries,
  logTimestampParts,
  parseLogText,
} from '../src/renderer/src/features/settings/lib/log-parser.ts';

test('desktop main.log entries keep their scope and fold continuation lines', () => {
  const entries = parseLogText([
    '[2026-10-10 02:38:06.270] [info]  [main] configured app identity: {',
    "  appId: 'com.cairnly.desktop',",
    '}',
    '[2026-10-10 02:39:28.291] [error] [updater] error Error: net::ERR_NETWORK_CHANGED',
    '    at SimpleURLLoaderWrapper.<anonymous> (node:electron/js2c/browser_init:2:118398)',
    '[2026-10-10 02:39:36.948] [warn]  initial runtime metadata: no LLMs available',
    '',
  ].join('\n'));

  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0], {
    index: 0,
    timestamp: '2026-10-10 02:38:06.270',
    level: 'info',
    scope: 'main',
    message: 'configured app identity: {',
    continuation: ["  appId: 'com.cairnly.desktop',", '}'],
  });
  assert.equal(entries[1].level, 'error');
  assert.equal(entries[1].scope, 'updater');
  assert.equal(entries[1].continuation.length, 1);
  assert.equal(entries[2].level, 'warn');
  assert.equal(entries[2].scope, null);
});

test('Runtime structlog, uvicorn and NDJSON lines parse to levels', () => {
  const entries = parseLogText([
    "2026-10-10 02:39:36 [debug    ] Failed to load gateway LLM models error='unavailable'",
    '2026-10-10 02:39:37 [warning  ] Socket.IO client slow',
    '2026-10-10T02:39:03-0700 INFO [uvicorn.error] Application startup complete.',
    '2026-10-10T02:47:47-0700 ERROR [uvicorn.access] 127.0.0.1:50155 - "GET /health HTTP/1.1" 500',
    '{"ts":"2026-10-10T09:38:18.152Z","level":"info","event":"runtime.setup.progress","detail":{"stage":"prereq","tool":"node","phase":"unchanged","message":"Node.js is already installed"}}',
    '{"ts":"2026-10-10T09:39:06.912Z","group":"document-tools","phase":"failed","error":"pip exited 1"}',
  ].join('\n'));

  assert.deepEqual(entries.map((entry) => entry.level), ['debug', 'warn', 'info', 'error', 'info', 'error']);
  assert.deepEqual(entries.map((entry) => entry.scope), [null, null, 'uvicorn.error', 'uvicorn.access', 'prereq', 'document-tools']);
  assert.equal(entries[4].message, 'Node.js is already installed · node · unchanged');
  assert.equal(entries[5].message, 'failed · pip exited 1');
  assert.equal(entries[4].timestamp, '2026-10-10T09:38:18.152Z');
});

test('a tail that starts mid-entry keeps the orphaned lines as one entry', () => {
  const entries = parseLogText('  at frame (a.js:1:1)\n  at frame (b.js:2:2)\n[2026-10-10 02:38:06.270] [info]  ready\n');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].level, null);
  assert.deepEqual(entries[0].continuation, ['  at frame (b.js:2:2)']);
});

test('filters match level floors and text anywhere in the entry', () => {
  const entries = parseLogText([
    '[2026-10-10 02:38:06.270] [info]  [ssh] host=a state=connected',
    '[2026-10-10 02:38:07.270] [warn]  [ssh] host=b state=unreachable',
    '[2026-10-10 02:38:08.270] [error] [updater] failed',
    '    at checkForUpdates (updater.js:1:1)',
  ].join('\n'));

  assert.deepEqual(countLogLevels(entries), { debug: 0, info: 1, warn: 1, error: 1 });
  assert.equal(filterLogEntries(entries, { level: 'all', query: '' }).length, 3);
  assert.equal(filterLogEntries(entries, { level: 'warn', query: '' }).length, 2);
  assert.equal(filterLogEntries(entries, { level: 'error', query: '' }).length, 1);
  assert.equal(filterLogEntries(entries, { level: 'all', query: 'CHECKFORUPDATES' }).length, 1);
  assert.equal(filterLogEntries(entries, { level: 'all', query: 'ssh' }).length, 2);
  assert.equal(
    entryText(entries[2]),
    '2026-10-10 02:38:08.270 ERROR [updater] failed\n    at checkForUpdates (updater.js:1:1)',
  );
});

test('timestamps split into date and local time', () => {
  assert.deepEqual(logTimestampParts('2026-10-10 02:38:06.270'), { date: '2026-10-10', time: '02:38:06' });
  assert.deepEqual(logTimestampParts('2026-10-10 02:39:36'), { date: '2026-10-10', time: '02:39:36' });
  const zoned = new Date('2026-10-10T09:38:18.152Z');
  const pad = (value: number) => String(value).padStart(2, '0');
  assert.deepEqual(logTimestampParts('2026-10-10T09:38:18.152Z'), {
    date: `${zoned.getFullYear()}-${pad(zoned.getMonth() + 1)}-${pad(zoned.getDate())}`,
    time: `${pad(zoned.getHours())}:${pad(zoned.getMinutes())}:${pad(zoned.getSeconds())}`,
  });
  assert.equal(logTimestampParts('2026-10-10T02:39:03-0700')?.time.length, 8);
  assert.equal(logTimestampParts(null), null);
  assert.equal(logTimestampParts('yesterday'), null);
});

test('Python warnings on stderr are their own entries, not part of the line above', () => {
  const entries = parseLogText([
    "2026-10-10 02:39:37 [debug    ] Failed to load gateway LLM models request_id=1",
    "/Users/me/.cairnly/runtime/versions/26.1009.2/pyapp/lib/python3.12/site-packages/local_runtime/skills/toolset.py:132: UserWarning: Skill 'x': SKILL.md body exceeds 500 lines",
    '  validate_skill_metadata(frontmatter, instructions)',
    'C:\\Users\\me\\.cairnly\\runtime\\toolset.py:34: DeprecationWarning: Duplicate skill',
  ].join('\n'));
  assert.equal(entries.length, 3);
  assert.deepEqual(entries[0].continuation, []);
  assert.equal(entries[1].level, 'warn');
  assert.equal(entries[1].scope, 'UserWarning');
  assert.equal(entries[1].message, "Skill 'x': SKILL.md body exceeds 500 lines");
  assert.deepEqual(entries[1].continuation, ['  validate_skill_metadata(frontmatter, instructions)']);
  assert.equal(entries[2].scope, 'DeprecationWarning');
});
