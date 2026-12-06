import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserLibraryService } from '../src/main/services/browser/BrowserLibraryService.ts';

test('automatic visit/title/favicon bursts share one save and one change notification', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const saved: unknown[] = [];
  const changes: unknown[] = [];
  const library = new BrowserLibraryService(
    { load: () => null, save: (data) => saved.push(structuredClone(data)) },
    (data) => changes.push(data),
  );
  for (let visit = 0; visit < 20; visit++) {
    library.recordVisit('https://example.com/a');
    library.updatePage('https://example.com/a', { title: `Title ${visit}` });
    library.updatePage('https://example.com/a', {
      favicon: `https://example.com/icon-${visit}.png`,
    });
  }
  assert.equal(
    saved.length,
    0,
    'native events must not perform full-file writes',
  );
  assert.equal(
    changes.length,
    0,
    'notifications and snapshot clones are batched too',
  );
  assert.equal(library.snapshot().history[0].visitCount, 20);
  t.mock.timers.tick(999);
  assert.equal(saved.length, 0);
  t.mock.timers.tick(1);
  assert.equal(saved.length, 1);
  assert.equal(changes.length, 1);
  const entry = (saved[0] as any).history[0];
  assert.equal(entry.title, 'Title 19');
  assert.equal(entry.favicon, 'https://example.com/icon-19.png');
  assert.equal(entry.visitCount, 20);
  t.mock.timers.tick(10_000);
  assert.equal(
    saved.length,
    1,
    'an unchanged library does not rewrite on a timer',
  );
});

test('continuous navigation does not postpone the pending history flush', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let saves = 0;
  const library = new BrowserLibraryService({
    load: () => null,
    save: () => saves++,
  });
  library.recordVisit('https://example.com/a');
  t.mock.timers.tick(600);
  library.recordVisit('https://example.com/b');
  t.mock.timers.tick(400);
  assert.equal(saves, 1);
  library.recordVisit('https://example.com/c');
  t.mock.timers.tick(1000);
  assert.equal(saves, 2);
});

test('explicit edits durably include pending visits and cancel their redundant timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let saved: any;
  let saves = 0;
  const library = new BrowserLibraryService({
    load: () => null,
    save: (data) => {
      saved = structuredClone(data);
      saves++;
    },
  });
  library.recordVisit('https://example.com/a', 'Article');
  library.update({
    type: 'saveBookmark',
    url: 'https://example.com/a',
    title: 'Saved',
  });
  assert.equal(saves, 1);
  assert.equal(saved.history[0].title, 'Article');
  assert.equal(saved.bookmarks[0].title, 'Saved');
  t.mock.timers.tick(1000);
  assert.equal(saves, 1);
  library.recordVisit('https://example.com/b');
  library.update({ type: 'clearHistory' });
  t.mock.timers.tick(1000);
  assert.equal(saves, 2);
  assert.deepEqual(
    saved.history,
    [],
    'cleared pending visits must not reappear',
  );
});

test('failed automatic saves retain the latest batch and retry without repeated immediate writes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = true;
  let attempts = 0;
  let saved: any;
  const errors: unknown[] = [];
  const library = new BrowserLibraryService(
    {
      load: () => null,
      save: (data) => {
        attempts++;
        if (fail) throw new Error('Disk full');
        saved = structuredClone(data);
      },
    },
    undefined,
    (error) => errors.push(error),
  );
  library.recordVisit('https://example.com/a', 'Initial');
  t.mock.timers.tick(1000);
  assert.equal(attempts, 1);
  assert.equal(errors.length, 1);
  assert.equal(saved, undefined);
  library.updatePage('https://example.com/a', { title: 'Latest' });
  t.mock.timers.tick(4999);
  assert.equal(attempts, 1);
  fail = false;
  t.mock.timers.tick(1);
  assert.equal(attempts, 2);
  assert.equal(saved.history[0].title, 'Latest');
  assert.equal(saved.history[0].visitCount, 1);
});

test('shutdown drains pending history and cancels timers even if the final save fails', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  let saved: any;
  let fail = false;
  const library = new BrowserLibraryService(
    {
      load: () => null,
      save: (data) => {
        attempts++;
        if (fail) throw new Error('Disk full');
        saved = structuredClone(data);
      },
    },
    undefined,
    () => {},
  );
  library.recordVisit('https://example.com/a');
  assert.equal(
    typeof library.dispose,
    'function',
    'library shutdown must expose a drain operation',
  );
  library.dispose();
  assert.equal(attempts, 1);
  assert.equal(saved.history[0].url, 'https://example.com/a');
  library.recordVisit('https://example.com/b');
  fail = true;
  assert.doesNotThrow(() => library.dispose());
  assert.equal(attempts, 2);
  t.mock.timers.tick(60_000);
  assert.equal(attempts, 2, 'shutdown must not leave a retry timer behind');
});

test('a rejected explicit write preserves pending history for the scheduled retry', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = true;
  let saved: any;
  const library = new BrowserLibraryService(
    {
      load: () => null,
      save: (data) => {
        if (fail) throw new Error('Disk full');
        saved = structuredClone(data);
      },
    },
    undefined,
    () => {},
  );
  library.recordVisit('https://example.com/a', 'Article');
  assert.throws(
    () =>
      library.update({
        type: 'saveBookmark',
        url: 'https://example.com/b',
        title: 'Rejected',
      }),
    /Disk full/,
  );
  assert.deepEqual(library.snapshot().bookmarks, []);
  assert.equal(library.snapshot().history[0]?.title, 'Article');
  fail = false;
  t.mock.timers.tick(1000);
  assert.equal(saved.history[0].title, 'Article');
  assert.deepEqual(saved.bookmarks, []);
});

test('pending history obeys the page limit and revisiting an evicted page starts a new entry', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let saved: any;
  const library = new BrowserLibraryService({
    load: () => null,
    save: (data) => {
      saved = structuredClone(data);
    },
  });
  for (let index = 0; index < 5001; index++) {
    library.recordVisit(`https://example.com/${index}`);
    t.mock.timers.tick(0.1);
  }
  assert.equal(library.snapshot().history.length, 5000);
  assert.ok(
    !library
      .snapshot()
      .history.some((item) => item.url === 'https://example.com/0'),
  );
  library.recordVisit('https://example.com/0', 'Revisited');
  assert.equal(library.snapshot().history[0].visitCount, 1);
  assert.equal(library.flush(), true);
  assert.equal(saved.history.length, 5000);
  assert.equal(saved.history[0].title, 'Revisited');
});

test('queued metadata remains isolated from retained snapshots and failed explicit edits', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let fail = false;
  const library = new BrowserLibraryService(
    {
      load: () => null,
      save: () => {
        if (fail) throw new Error('Disk full');
      },
    },
    undefined,
    () => {},
  );
  library.recordVisit('https://example.com/a', 'Original');
  const retained = library.snapshot();
  library.updatePage('https://example.com/a', {
    title: '',
    favicon: 'https://example.com/icon.png',
  });
  assert.equal(retained.history[0].favicon, undefined);
  assert.equal(library.snapshot().history[0].title, 'Original');
  const pending = library.snapshot();
  pending.history[0].title = 'Caller mutation';
  fail = true;
  assert.throws(() => library.update({ type: 'clearHistory' }), /Disk full/);
  assert.equal(library.snapshot().history[0].title, 'Original');
  assert.equal(
    library.snapshot().history[0].favicon,
    'https://example.com/icon.png',
  );
  library.dispose();
});

function fixture() {
  let saved: unknown;
  const persistence = {
    load: () => saved,
    save: (data: unknown) => {
      saved = structuredClone(data);
    },
  };
  return {
    library: new BrowserLibraryService(persistence),
    restart: () => new BrowserLibraryService(persistence),
  };
}

test('import merges bookmarks and history durably without overwriting saved titles', () => {
  const { library, restart } = fixture();
  library.update({
    type: 'saveBookmark',
    url: 'https://example.com/a',
    title: 'My title',
  });
  const data = {
    bookmarks: [
      { url: 'https://example.com/a', title: 'Imported title' },
      { url: 'https://example.com/b', title: 'B', createdAt: 1700000000000 },
    ],
    history: [
      {
        url: 'https://example.com/b',
        title: 'B',
        lastVisited: 1700000000000,
        visitCount: 9,
      },
    ],
    skipped: 0,
  };
  let result: any;
  assert.doesNotThrow(() => {
    result = (library as any).mergeImport(data);
  }, 'browser library must accept imported data');
  assert.equal(result.bookmarksAdded, 1);
  assert.equal(result.historyAdded, 1);
  assert.equal(restart().snapshot().bookmarks[0].title, 'My title');
  assert.equal(restart().snapshot().bookmarks[1].createdAt, 1700000000000);
  assert.equal(restart().snapshot().history[0].visitCount, 9);
  assert.equal(restart().snapshot().history[0].lastVisited, 1700000000000);
});

test('repeated import does not duplicate bookmarks or inflate visits', () => {
  const { library } = fixture();
  const data = {
    bookmarks: [{ url: 'https://example.com', title: 'Saved' }],
    history: [
      {
        url: 'https://example.com',
        title: 'Page',
        lastVisited: 1700000000000,
        visitCount: 7,
      },
    ],
    skipped: 0,
  };
  assert.doesNotThrow(() => (library as any).mergeImport(data));
  const again = (library as any).mergeImport(data);
  assert.equal(again.bookmarksAdded, 0);
  assert.equal(again.historyAdded, 0);
  assert.equal(again.historyUpdated, 0);
  assert.equal(library.snapshot().bookmarks.length, 1);
  assert.equal(library.snapshot().history[0].visitCount, 7);
});

test('import summaries count each changed existing history page once', () => {
  const { library } = fixture();
  library.mergeImport({
    bookmarks: [],
    history: [
      { url: 'https://example.com/existing', lastVisited: 1600000000000 },
    ],
    skipped: 0,
  });
  const result = library.mergeImport({
    bookmarks: [],
    history: [
      { url: 'https://example.com/new', lastVisited: 1700000000000 },
      { url: 'https://example.com/new', lastVisited: 1700000001000 },
      { url: 'https://example.com/existing', lastVisited: 1700000000000 },
      { url: 'https://example.com/existing', lastVisited: 1700000001000 },
    ],
    skipped: 0,
  });
  assert.equal(result.historyAdded, 1);
  assert.equal(result.historyUpdated, 1);
  assert.equal(library.snapshot().history.length, 2);
});

test('import rejects unsafe rows and keeps newer local history', () => {
  const { library } = fixture();
  library.recordVisit('https://example.com', 'Local title');
  const before = library.snapshot().history[0];
  let result: any;
  assert.doesNotThrow(() => {
    result = (library as any).mergeImport({
      bookmarks: [
        { url: 'javascript:alert(1)', title: 'Unsafe' },
        { url: 'https://user:password@example.com/a', title: 'A' },
      ],
      history: [
        {
          url: 'https://example.com',
          title: 'Old title',
          lastVisited: 1700000000000,
          visitCount: 4,
        },
        { url: 'data:text/html,secret', lastVisited: 1 },
      ],
      skipped: 0,
    });
  });
  assert.equal(result.skipped, 2);
  assert.equal(library.snapshot().bookmarks[0].url, 'https://example.com/a');
  assert.equal(library.snapshot().history[0].title, 'Local title');
  assert.equal(library.snapshot().history[0].lastVisited, before.lastVisited);
  assert.equal(library.snapshot().history[0].visitCount, 4);
});

test('history import keeps the newest 5000 pages and reports rows outside that window', () => {
  const { library } = fixture();
  assert.doesNotThrow(() =>
    (library as any).mergeImport({
      bookmarks: [],
      history: Array.from({ length: 5002 }, (_, index) => ({
        url: `https://example.com/${index}`,
        title: String(index),
        lastVisited: 1700000000000 + index,
        visitCount: 1,
      })),
      skipped: 0,
    }),
  );
  assert.equal(library.snapshot().history.length, 5000);
  assert.equal(library.snapshot().history[0].url, 'https://example.com/5001');
  assert.equal(library.snapshot().history.at(-1)?.url, 'https://example.com/2');
});

test('a failed import write preserves the complete existing library', () => {
  let fail = false;
  const library = new BrowserLibraryService({
    load: () => undefined,
    save: () => {
      if (fail) throw new Error('Disk full');
    },
  });
  library.update({
    type: 'saveBookmark',
    url: 'https://example.com',
    title: 'Existing',
  });
  const before = library.snapshot();
  fail = true;
  assert.throws(
    () =>
      (library as any).mergeImport({
        bookmarks: [{ url: 'https://example.com/new', title: 'New' }],
        history: [],
        skipped: 0,
      }),
    /Disk full/,
  );
  assert.deepEqual(library.snapshot(), before);
});

test('bookmarks can be saved, edited, restored after restart and removed', () => {
  const { library, restart } = fixture();
  library.update({
    type: 'saveBookmark',
    url: 'https://example.com/docs',
    title: 'Docs',
  });
  const bookmark = library.snapshot().bookmarks[0];
  assert.equal(bookmark?.title, 'Docs');
  library.update({
    type: 'saveBookmark',
    id: bookmark.id,
    url: bookmark.url,
    title: 'Handbook',
  });
  assert.equal(library.snapshot().bookmarks.length, 1);
  assert.equal(restart().snapshot().bookmarks[0].title, 'Handbook');
  library.update({ type: 'removeBookmark', id: bookmark.id });
  assert.deepEqual(restart().snapshot().bookmarks, []);
});

test('title changes do not count as another visit and history can be deleted', () => {
  const { library, restart } = fixture();
  library.recordVisit('https://example.com/a', 'Loading');
  library.updatePage('https://example.com/a', {
    title: 'Article',
    favicon: 'https://example.com/icon.png',
  });
  assert.equal(library.snapshot().history[0]?.visitCount, 1);
  assert.equal(library.snapshot().history[0]?.title, 'Article');
  library.recordVisit('https://example.com/a', 'Article');
  assert.equal(library.flush(), true);
  assert.equal(restart().snapshot().history[0].visitCount, 2);
  library.update({ type: 'removeHistory', url: 'https://example.com/a' });
  assert.deepEqual(restart().snapshot().history, []);
});

test('clearing history preserves bookmarks and internal new tabs are not history', () => {
  const { library, restart } = fixture();
  library.update({
    type: 'saveBookmark',
    url: 'https://example.com',
    title: 'Example',
  });
  library.recordVisit('about:blank');
  library.recordVisit('cairnly://new-tab');
  assert.deepEqual(library.snapshot().history, []);
  library.recordVisit('https://example.com');
  library.update({ type: 'clearHistory' });
  assert.deepEqual(restart().snapshot().history, []);
  assert.equal(restart().snapshot().bookmarks.length, 1);
});

test('legacy autocomplete history migrates once without corrupt rows or inflated visits', () => {
  const { library, restart } = fixture();
  const entries = [
    {
      url: 'https://example.com',
      title: 'Example',
      lastVisited: 100,
      visitCount: 4,
    },
    { url: 'javascript:alert(1)', title: 'Invalid' },
    { url: 32 },
  ];
  library.update({ type: 'importLegacyHistory', entries });
  library.update({ type: 'importLegacyHistory', entries });
  assert.equal(restart().snapshot().history.length, 1);
  assert.equal(restart().snapshot().history[0]?.visitCount, 4);
});

test('invalid bookmark URLs are rejected and preferences persist', () => {
  const { library, restart } = fixture();
  assert.throws(() =>
    library.update({
      type: 'saveBookmark',
      url: 'javascript:alert(1)',
      title: 'Unsafe',
    }),
  );
  library.update({
    type: 'preferences',
    searchEngine: 'duckduckgo',
  });
  assert.equal(restart().snapshot().preferences.searchEngine, 'duckduckgo');
});

test('a history storage failure does not interrupt navigation and later visits recover', () => {
  let fail = true;
  let saved: any;
  const library = new BrowserLibraryService(
    {
      load: () => null,
      save: (data) => {
        if (fail) throw new Error('Disk full');
        saved = structuredClone(data);
      },
    },
    undefined,
    () => {},
  );
  assert.doesNotThrow(() => library.recordVisit('https://example.com/a'));
  assert.equal(library.flush(), false);
  assert.equal(saved, undefined, 'a failed batch is not durable');
  assert.equal(
    library.snapshot().history[0]?.visitCount,
    1,
    'the live visit survives for retry',
  );
  fail = false;
  assert.equal(library.flush(), true);
  assert.equal(saved.history[0].visitCount, 1);
  assert.equal(library.snapshot().history[0]?.visitCount, 1);
  fail = true;
  assert.doesNotThrow(() =>
    library.updatePage('https://example.com/a', { title: 'New title' }),
  );
  assert.equal(library.flush(), false);
  assert.equal(library.snapshot().history[0]?.title, 'New title');
  assert.equal(saved.history[0].title, 'https://example.com/a');
  assert.throws(
    () =>
      library.update({
        type: 'saveBookmark',
        url: 'https://example.com',
        title: 'Example',
      }),
    /Disk full/,
    'explicit edits still report storage failures',
  );
  library.dispose();
});

test('bookmark edits accept website and loopback addresses without a scheme', () => {
  const { library } = fixture();
  library.update({
    type: 'saveBookmark',
    url: 'example.com/docs',
    title: 'Docs',
  });
  assert.equal(
    library.snapshot().bookmarks[0]?.url,
    'https://example.com/docs',
  );
  library.update({
    type: 'saveBookmark',
    url: 'localhost:3000/app',
    title: 'Local app',
  });
  assert.equal(
    library.snapshot().bookmarks[1]?.url,
    'http://localhost:3000/app',
  );
  assert.throws(() =>
    library.update({
      type: 'saveBookmark',
      url: 'some search terms',
      title: 'Invalid',
    }),
  );
});
