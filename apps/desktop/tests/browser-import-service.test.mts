import assert from 'node:assert/strict';
import test from 'node:test';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  readdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import initSqlJs from 'sql.js';
import { BrowserLibraryService } from '../src/main/services/browser/BrowserLibraryService.ts';

const require = createRequire(import.meta.url);
const SQL = await initSqlJs({
  locateFile: (file) => join(dirname(require.resolve('sql.js')), file),
});
async function importer() {
  try {
    return await import('../src/main/services/browser/BrowserImportService.ts');
  } catch (error) {
    assert.fail(
      `Browser import must read profiles and prepare a reviewable import: ${String(error)}`,
    );
  }
}
async function home(t: test.TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'cairnly-import-source-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}
async function file(path: string, value: string | Uint8Array) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
}
async function database(path: string, sql: string) {
  const db = new SQL.Database();
  try {
    db.run(sql);
    await file(path, db.export());
  } finally {
    db.close();
  }
}
function library() {
  let saved: unknown;
  let fail = false;
  const service = new BrowserLibraryService({
    load: () => saved,
    save: (data) => {
      if (fail) throw new Error('Disk full');
      saved = structuredClone(data);
    },
  });
  return {
    service,
    fail: (value: boolean) => {
      fail = value;
    },
    restart: () =>
      new BrowserLibraryService({
        load: () => saved,
        save: (data) => {
          saved = data;
        },
      }),
  };
}
const bookmarkJson = JSON.stringify({
  roots: {
    bookmark_bar: {
      children: [
        {
          type: 'url',
          url: 'https://example.com/bookmark',
          name: 'Saved page',
          date_added: '13344473600000000',
        },
      ],
    },
  },
});

test('installed Chromium profiles expose names and available data without exposing paths', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const chrome = join(root, 'Library/Application Support/Google/Chrome');
  await file(join(chrome, 'Default/Bookmarks'), bookmarkJson);
  await file(join(chrome, 'Profile 2/History'), 'not read during discovery');
  await file(
    join(chrome, 'Local State'),
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: 'Personal' },
          'Profile 2': { name: 'Work' },
        },
      },
    }),
  );
  const service = new BrowserImportService(library().service, {
    home: root,
    platform: 'darwin',
    env: {},
  });
  const profiles = await service.profiles();
  assert.deepEqual(
    profiles.map(({ browser, name, bookmarks, history }) => ({
      browser,
      name,
      bookmarks,
      history,
    })),
    [
      { browser: 'Chrome', name: 'Personal', bookmarks: true, history: false },
      { browser: 'Chrome', name: 'Work', bookmarks: false, history: true },
    ],
  );
  assert.ok(
    profiles.every((profile) => !JSON.stringify(profile).includes(root)),
  );
  await assert.rejects(
    service.prepareProfile(1, {
      profileId: join(root, 'secret'),
      bookmarks: true,
      history: false,
    }),
    /profile|available/i,
  );
});

test('Chrome profile import converts history time and reads only the selected category', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const profile = join(
    root,
    'Library/Application Support/Google/Chrome/Default',
  );
  await file(join(profile, 'Bookmarks'), '{invalid JSON');
  await database(
    join(profile, 'History'),
    "CREATE TABLE urls (url TEXT,title TEXT,last_visit_time INTEGER,visit_count INTEGER); INSERT INTO urls VALUES ('https://example.com/history','Visited page',13344473600000000,12);",
  );
  const before = await readFile(join(profile, 'History'));
  const state = library();
  const service = new BrowserImportService(state.service, {
    home: root,
    platform: 'darwin',
    env: {},
  });
  const [source] = await service.profiles();
  const preview = await service.prepareProfile(4, {
    profileId: source.id,
    bookmarks: false,
    history: true,
  });
  assert.equal(preview.history, 1);
  assert.equal(preview.bookmarks, 0);
  assert.equal(
    state.service.snapshot().history.length,
    0,
    'preview cannot modify the library',
  );
  service.apply(4, preview.token);
  assert.equal(
    state.restart().snapshot().history[0].lastVisited,
    1700000000000,
  );
  assert.equal(state.restart().snapshot().history[0].visitCount, 12);
  assert.deepEqual(await readFile(join(profile, 'History')), before);
  assert.deepEqual((await readdir(profile)).sort(), ['Bookmarks', 'History']);
});

test('Firefox registered custom profiles import both bookmarks and history from places', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const profile = join(root, 'custom-firefox-profile');
  await file(
    join(root, 'Library/Application Support/Firefox/profiles.ini'),
    `[Profile0]\nName=Custom\nIsRelative=0\nPath=${profile}\n`,
  );
  await database(
    join(profile, 'places.sqlite'),
    "CREATE TABLE moz_places (id INTEGER PRIMARY KEY,url TEXT,title TEXT,last_visit_date INTEGER,visit_count INTEGER); CREATE TABLE moz_bookmarks (id INTEGER,type INTEGER,fk INTEGER,title TEXT,dateAdded INTEGER,position INTEGER); INSERT INTO moz_places VALUES (1,'https://example.com/firefox','History title',1700000000000000,9); INSERT INTO moz_bookmarks VALUES (2,1,1,'Bookmark title',1690000000000000,0);",
  );
  const state = library();
  const service = new BrowserImportService(state.service, {
    home: root,
    platform: 'darwin',
    env: {},
  });
  const [source] = await service.profiles();
  assert.equal(source.browser, 'Firefox');
  const preview = await service.prepareProfile(1, {
    profileId: source.id,
    bookmarks: true,
    history: true,
  });
  assert.equal(preview.bookmarks, 1);
  assert.equal(preview.history, 1);
  service.apply(1, preview.token);
  assert.equal(state.service.snapshot().bookmarks[0].title, 'Bookmark title');
  assert.equal(state.service.snapshot().bookmarks[0].createdAt, 1690000000000);
  assert.equal(state.service.snapshot().history[0].title, 'History title');
  assert.equal(state.service.snapshot().history[0].lastVisited, 1700000000000);
});

test('Windows and Linux browser discovery uses the platform profile roots', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const local = join(root, 'local-app-data');
  await file(
    join(local, 'Microsoft/Edge/User Data/Default/Bookmarks'),
    bookmarkJson,
  );
  const windows = new BrowserImportService(library().service, {
    home: root,
    platform: 'win32',
    env: { LOCALAPPDATA: local, APPDATA: join(root, 'roaming') },
  });
  assert.equal((await windows.profiles())[0].browser, 'Edge');
  const config = join(root, 'xdg-config');
  await file(
    join(config, 'BraveSoftware/Brave-Browser/Profile 1/Bookmarks'),
    bookmarkJson,
  );
  const linux = new BrowserImportService(library().service, {
    home: root,
    platform: 'linux',
    env: { XDG_CONFIG_HOME: config },
  });
  assert.equal((await linux.profiles())[0].browser, 'Brave');
});

test('file preview tokens are private to the window, expire, and can be cancelled', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const path = join(root, 'bookmarks.html');
  await file(path, '<DL><DT><A HREF="https://example.com/a">Saved</A></DL>');
  let now = 1700000000000;
  const state = library();
  const service = new BrowserImportService(state.service, {
    home: root,
    platform: 'darwin',
    env: {},
    now: () => now,
  });
  const preview = await service.prepareFile(10, path, {
    bookmarks: true,
    history: false,
  });
  assert.equal(preview.source, 'bookmarks.html');
  assert.equal(preview.bookmarks, 1);
  assert.deepEqual(Object.keys(preview).sort(), [
    'bookmarks',
    'history',
    'skipped',
    'source',
    'token',
  ]);
  assert.throws(
    () => service.apply(11, preview.token),
    /preview|window|expired/i,
  );
  assert.equal(state.service.snapshot().bookmarks.length, 0);
  service.cancel(10, preview.token);
  assert.throws(() => service.apply(10, preview.token), /preview|expired/i);
  const expired = await service.prepareFile(10, path, {
    bookmarks: true,
    history: false,
  });
  now += 20 * 60 * 1000;
  assert.throws(() => service.apply(10, expired.token), /preview|expired/i);
});

test('a failed persistence write keeps the preview retryable and a successful import consumes it', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const path = join(root, 'library.json');
  await file(
    path,
    JSON.stringify({
      bookmarks: [{ url: 'https://example.com/a', title: 'A' }],
      history: [
        {
          url: 'https://example.com/a',
          lastVisited: 1700000000000,
          visitCount: 4,
        },
      ],
    }),
  );
  const state = library();
  const service = new BrowserImportService(state.service, {
    home: root,
    platform: 'darwin',
    env: {},
  });
  const preview = await service.prepareFile(1, path, {
    bookmarks: true,
    history: true,
  });
  state.fail(true);
  assert.throws(() => service.apply(1, preview.token), /Disk full/);
  assert.equal(state.service.snapshot().bookmarks.length, 0);
  state.fail(false);
  assert.equal(service.apply(1, preview.token).bookmarksAdded, 1);
  assert.throws(() => service.apply(1, preview.token), /preview|expired/i);
  const repeat = await service.prepareFile(1, path, {
    bookmarks: true,
    history: true,
  });
  const result = service.apply(1, repeat.token);
  assert.equal(result.bookmarksAdded, 0);
  assert.equal(result.historyAdded, 0);
  assert.equal(state.restart().snapshot().history[0].visitCount, 4);
});

test('SQLite file import includes committed WAL history without changing the source', async (t) => {
  const { BrowserImportService } = await importer();
  const { DatabaseSync } = await import('node:sqlite');
  const root = await home(t);
  const path = join(root, 'History');
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE urls (url TEXT,title TEXT,last_visit_time INTEGER,visit_count INTEGER); INSERT INTO urls VALUES ('https://example.com/wal','Latest WAL visit',13344473600000000,5);",
  );
  const before = await readFile(path);
  const beforeWal = await readFile(`${path}-wal`);
  const state = library();
  const service = new BrowserImportService(state.service, {
    home: root,
    platform: 'darwin',
    env: {},
  });
  const preview = await service.prepareFile(1, path, {
    bookmarks: false,
    history: true,
  });
  assert.equal(preview.history, 1);
  service.apply(1, preview.token);
  assert.equal(state.service.snapshot().history[0].title, 'Latest WAL visit');
  assert.deepEqual(await readFile(path), before);
  assert.deepEqual(await readFile(`${path}-wal`), beforeWal);
});

test('an unsupported database and empty selection leave the library untouched', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const path = join(root, 'unrelated.sqlite');
  await database(path, 'CREATE TABLE secret (value TEXT);');
  const state = library();
  const service = new BrowserImportService(state.service, {
    home: root,
    platform: 'darwin',
    env: {},
  });
  await assert.rejects(
    service.prepareFile(1, path, { bookmarks: false, history: true }),
    /supported|browser|history/i,
  );
  await assert.rejects(
    service.prepareFile(1, path, { bookmarks: false, history: false }),
    /choose|select/i,
  );
  assert.equal(state.service.snapshot().history.length, 0);
});

test('a forged WAL cannot request an unbounded database allocation', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const path = join(root, 'History');
  await database(
    path,
    'CREATE TABLE urls (url TEXT,title TEXT,last_visit_time INTEGER,visit_count INTEGER);',
  );
  const wal = Buffer.alloc(32 + 24 + 4096);
  wal.writeUInt32BE(0x377f0682, 0);
  wal.writeUInt32BE(4096, 8);
  wal.writeUInt32BE(1, 32);
  wal.writeUInt32BE(0xffffffff, 36);
  await writeFile(`${path}-wal`, wal);
  const service = new BrowserImportService(library().service, {
    home: root,
    platform: 'darwin',
    env: {},
  });
  await assert.rejects(
    service.prepareFile(1, path, { bookmarks: false, history: true }),
    /large|invalid/i,
  );
});

test('closing the preview owner releases its import data', async (t) => {
  const { BrowserImportService } = await importer();
  const root = await home(t);
  const path = join(root, 'Bookmarks');
  await file(path, bookmarkJson);
  const state = library();
  const service = new BrowserImportService(state.service, {
    home: root,
    platform: 'darwin',
    env: {},
  });
  const preview = await service.prepareFile(2, path, {
    bookmarks: true,
    history: false,
  });
  service.releaseOwner(2);
  assert.throws(() => service.apply(2, preview.token), /preview|expired/i);
  assert.equal(state.service.snapshot().bookmarks.length, 0);
});
