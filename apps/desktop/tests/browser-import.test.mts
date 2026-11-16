import assert from 'node:assert/strict';
import test from 'node:test';

async function parsers() {
  try {
    return await import('../src/main/services/browser/browser-import-parsers.ts');
  } catch (error) {
    assert.fail(
      `Browser import parsers must accept supported exports: ${String(error)}`,
    );
  }
}

test('Netscape bookmark HTML decodes text and dates without executing markup', async () => {
  const { parseBrowserExport } = await parsers();
  const data = parseBrowserExport(
    '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><DT><H3>Folder</H3><DL><DT><A HREF="https://example.com/?a=1&amp;b=2" ADD_DATE="1700000000"><B>Research</B> &amp; notes</A><DT><A HREF="javascript:alert(1)">Unsafe</A></DL></DL>',
    'html',
  );
  assert.deepEqual(data.bookmarks, [
    {
      url: 'https://example.com/?a=1&b=2',
      title: 'Research & notes',
      createdAt: 1700000000000,
    },
  ]);
  assert.equal(data.skipped, 1);
});

test('Chrome and Firefox bookmark exports flatten nested folders', async () => {
  const { parseBrowserExport } = await parsers();
  const chrome = parseBrowserExport(
    JSON.stringify({
      roots: {
        bookmark_bar: {
          children: [
            {
              type: 'folder',
              children: [
                {
                  type: 'url',
                  url: 'https://example.com/a',
                  name: 'Chrome page',
                  date_added: '13344473600000000',
                },
              ],
            },
          ],
        },
      },
    }),
    'json',
  );
  assert.equal(chrome.bookmarks[0].title, 'Chrome page');
  assert.equal(chrome.bookmarks[0].createdAt, 1700000000000);
  const firefox = parseBrowserExport(
    JSON.stringify({
      type: 'text/x-moz-place-container',
      children: [
        {
          uri: 'https://example.com/b',
          title: 'Firefox page',
          dateAdded: 1700000000000000,
        },
      ],
    }),
    'json',
  );
  assert.equal(firefox.bookmarks[0].createdAt, 1700000000000);
});

test('Takeout JSON and quoted CSV preserve history dates and counts', async () => {
  const { parseBrowserExport } = await parsers();
  const json = parseBrowserExport(
    JSON.stringify({
      'Browser History': [
        {
          url: 'https://example.com',
          title: 'A',
          time_usec: '1700000000000000',
          visit_count: 3,
        },
      ],
    }),
    'json',
  );
  assert.equal(json.history[0].lastVisited, 1700000000000);
  assert.equal(json.history[0].visitCount, 3);
  const csv = parseBrowserExport(
    '\ufeffurl,title,lastVisited,visitCount\r\nhttps://example.com,"A, ""quote""\ncontinued",2023-11-14T22:13:20Z,8\r\n',
    'csv',
  );
  assert.equal(csv.history[0].title, 'A, "quote"\ncontinued');
  assert.equal(csv.history[0].lastVisited, 1700000000000);
  assert.equal(csv.history[0].visitCount, 8);
});

test('library JSON rejects invalid rows and a wrong export has an actionable error', async () => {
  const { parseBrowserExport } = await parsers();
  const data = parseBrowserExport(
    JSON.stringify({
      bookmarks: [
        { url: 'https://example.com', title: 'A' },
        { url: 'data:text/html,hi' },
      ],
      history: [
        { url: 'https://example.com', lastVisited: 'nonsense' },
        { url: 'https://example.com/a', lastVisited: 1700000000000 },
      ],
    }),
    'json',
  );
  assert.equal(data.bookmarks.length, 1);
  assert.equal(data.history.length, 1);
  assert.equal(data.skipped, 2);
  assert.throws(
    () => parseBrowserExport('{"unrelated":true}', 'json'),
    /supported|recogniz/i,
  );
  assert.throws(
    () => parseBrowserExport('url,title\nhttps://example.com,A', 'csv'),
    /date|time|column/i,
  );
  assert.throws(
    () => parseBrowserExport('<p>Not bookmarks</p>', 'html'),
    /bookmark/i,
  );
});

test('an unchecked export category contributes neither records nor skipped-row counts', async () => {
  const { parseBrowserExport } = await parsers();
  const data = parseBrowserExport(
    JSON.stringify({
      bookmarks: [{ url: 'https://example.com/a' }],
      history: [
        { url: 'https://example.com/b', lastVisited: 1700000000000 },
        { url: 'invalid' },
      ],
    }),
    'json',
    { bookmarks: true, history: false },
  );
  assert.equal(data.bookmarks.length, 1);
  assert.equal(data.history.length, 0);
  assert.equal(data.skipped, 0);
});

test('Chrome history CSV converts its last_visit_time field from the browser epoch', async () => {
  const { parseBrowserExport } = await parsers();
  const data = parseBrowserExport(
    'url,title,last_visit_time,visit_count\nhttps://example.com,Visited,13344473600000000,8',
    'csv',
  );
  assert.equal(data.history[0]?.lastVisited, 1700000000000);
  assert.equal(data.history[0]?.visitCount, 8);
});

test('ISO history dates remain absolute in browser-specific CSV timestamp columns', async () => {
  const { parseBrowserExport } = await parsers();
  for (const column of ['last_visit_time', 'last_visit_date', 'time_usec']) {
    const data = parseBrowserExport(
      `url,title,${column}\nhttps://example.com,Visited,2023-11-14T22:13:20Z`,
      'csv',
    );
    assert.equal(data.history[0]?.lastVisited, 1700000000000, column);
    assert.equal(data.skipped, 0, column);
  }
});

test('negative numeric history dates are skipped instead of parsed as calendar dates', async () => {
  const { parseBrowserExport } = await parsers();
  const data = parseBrowserExport(
    JSON.stringify({
      history: [{ url: 'https://example.com', lastVisited: '-1' }],
    }),
    'json',
  );
  assert.equal(data.history.length, 0);
  assert.equal(data.skipped, 1);
});

test('a wide bookmark folder produces an actionable size error without overflowing the stack', async () => {
  const { parseBrowserExport } = await parsers();
  const content = JSON.stringify({
    roots: {
      bookmark_bar: {
        children: Array.from({ length: 140000 }, () => ({
          type: 'url',
          url: 'https://example.com',
        })),
      },
    },
  });
  assert.throws(
    () => parseBrowserExport(content, 'json'),
    /too large|smaller/i,
  );
});

test('Takeout visit records retain the latest page and count distinct visits once', async () => {
  const { parseBrowserExport } = await parsers();
  const data = parseBrowserExport(
    JSON.stringify({
      'Browser History': [
        {
          url: 'https://example.com/a',
          title: 'Old title',
          time_usec: 1700000000000000,
        },
        {
          url: 'https://example.com/a',
          title: 'Latest title',
          time_usec: 1700000001000000,
        },
        {
          url: 'https://example.com/a',
          title: 'Old title',
          time_usec: 1700000000000000,
        },
      ],
    }),
    'json',
  );
  assert.equal(data.history.length, 1);
  assert.equal(data.history[0].lastVisited, 1700000001000);
  assert.equal(data.history[0].title, 'Latest title');
  assert.equal(data.history[0].visitCount, 2);
});
