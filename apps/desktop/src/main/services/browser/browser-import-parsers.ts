import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import type {
  BrowserImportData,
  BrowserImportSelection,
} from '../../../shared/browser-import-types.js';

type Row = Record<string, unknown>;
type DateUnit = 'milliseconds' | 'seconds' | 'microseconds' | 'chrome';
const MAX_ROWS = 100_000;

function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : {};
}

function pageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return null;
    url.username = '';
    url.password = '';
    return url.href;
  } catch {
    return null;
  }
}

export function importTimestamp(
  value: unknown,
  unit: DateUnit = 'milliseconds',
): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const isNumeric =
    typeof value === 'number' ||
    (typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim()));
  let time =
    isNumeric
      ? Number(value)
      : typeof value === 'string'
        ? Date.parse(value)
        : NaN;
  // ISO dates are already absolute milliseconds, regardless of the column name.
  if (isNumeric) {
    if (unit === 'chrome') time = time / 1000 - 11_644_473_600_000;
    if (unit === 'microseconds') time /= 1000;
    if (unit === 'seconds') time *= 1000;
  }
  return Number.isFinite(time) && time > 0 && time <= Date.now() + 300_000
    ? Math.floor(time)
    : undefined;
}

/** Validate exported records before they become a preview or persisted library input. */
export function normalizeImportData(
  bookmarks: unknown[],
  history: unknown[],
  choices: BrowserImportSelection = { bookmarks: true, history: true },
): BrowserImportData {
  if (!choices.bookmarks) bookmarks = [];
  if (!choices.history) history = [];
  if (bookmarks.length + history.length > MAX_ROWS)
    throw new Error(
      'This export is too large. Choose a smaller export (up to 100,000 records).',
    );
  const data: BrowserImportData = { bookmarks: [], history: [], skipped: 0 };
  for (const value of bookmarks) {
    const item = row(value);
    const url = pageUrl(item.url);
    if (!url) {
      data.skipped++;
      continue;
    }
    const createdAt = importTimestamp(item.createdAt);
    data.bookmarks.push({
      url,
      title:
        typeof item.title === 'string' ? item.title.trim().slice(0, 1000) : url,
      ...(createdAt ? { createdAt } : {}),
    });
  }
  for (const value of history) {
    const item = row(value);
    const url = pageUrl(item.url);
    const lastVisited = importTimestamp(item.lastVisited);
    if (!url || !lastVisited) {
      data.skipped++;
      continue;
    }
    const count = Number(item.visitCount);
    data.history.push({
      url,
      title:
        typeof item.title === 'string' ? item.title.trim().slice(0, 1000) : url,
      lastVisited,
      visitCount: Number.isSafeInteger(count) && count > 0 ? count : 1,
    });
  }
  return data;
}

function bookmarkTree(roots: unknown[], firefox: boolean): unknown[] {
  const pending = [...roots].reverse();
  const bookmarks: unknown[] = [];
  let visited = 0;
  while (pending.length) {
    if (++visited > MAX_ROWS * 2)
      throw new Error(
        'This bookmark export is too large. Choose a smaller export.',
      );
    const item = row(pending.pop());
    if (firefox ? typeof item.uri === 'string' : item.type === 'url') {
      bookmarks.push({
        url: firefox ? item.uri : item.url,
        title: firefox ? item.title : item.name,
        createdAt: importTimestamp(
          firefox ? item.dateAdded : item.date_added,
          firefox ? 'microseconds' : 'chrome',
        ),
      });
    }
    if (Array.isArray(item.children)) {
      for (let index = item.children.length - 1; index >= 0; index--)
        pending.push(item.children[index]);
    }
  }
  return bookmarks;
}

function historyRow(value: unknown): Row {
  const item = row(value);
  let lastVisited: unknown =
    item.lastVisited ??
    item.lastVisitTime ??
    item.timestamp ??
    item.date ??
    item.time;
  if ('time_usec' in item)
    lastVisited = importTimestamp(item.time_usec, 'microseconds');
  else if ('last_visit_time' in item)
    lastVisited = importTimestamp(item.last_visit_time, 'chrome');
  else if ('last_visit_date' in item)
    lastVisited = importTimestamp(item.last_visit_date, 'microseconds');
  else if (
    (typeof lastVisited === 'number' || typeof lastVisited === 'string') &&
    /^\d{10}$/.test(String(lastVisited))
  )
    lastVisited = importTimestamp(lastVisited, 'seconds');
  return {
    url: item.url,
    title: item.title,
    lastVisited,
    visitCount: item.visitCount ?? item.visit_count,
  };
}

function aggregateVisits(data: BrowserImportData): BrowserImportData {
  const pages = new Map<
    string,
    { entry: BrowserImportData['history'][number]; visits: Set<number> }
  >();
  for (const entry of data.history) {
    const previous = pages.get(entry.url);
    if (!previous) {
      pages.set(entry.url, {
        entry: { ...entry },
        visits: new Set([entry.lastVisited]),
      });
      continue;
    }
    previous.visits.add(entry.lastVisited);
    const count = Math.max(
      previous.entry.visitCount ?? 1,
      entry.visitCount ?? 1,
      previous.visits.size,
    );
    if (entry.lastVisited > previous.entry.lastVisited)
      previous.entry = { ...entry };
    previous.entry.visitCount = count;
  }
  return { ...data, history: [...pages.values()].map((page) => page.entry) };
}

function parseJson(
  content: string,
  choices: BrowserImportSelection,
): BrowserImportData {
  let value: unknown;
  try {
    value = JSON.parse(content.replace(/^\ufeff/, ''));
  } catch {
    throw new Error(
      'This file is not valid JSON. Choose a bookmark or history export.',
    );
  }
  const item = row(value);
  if (item.roots && typeof item.roots === 'object')
    return normalizeImportData(
      choices.bookmarks
        ? bookmarkTree(Object.values(row(item.roots)), false)
        : [],
      [],
      choices,
    );
  if (
    item.type === 'text/x-moz-place-container' &&
    Array.isArray(item.children)
  )
    return normalizeImportData(
      choices.bookmarks ? bookmarkTree([item], true) : [],
      [],
      choices,
    );
  if (Array.isArray(item['Browser History']))
    return aggregateVisits(
      normalizeImportData(
        [],
        choices.history ? item['Browser History'].map(historyRow) : [],
        choices,
      ),
    );
  if (Array.isArray(item.bookmarks) || Array.isArray(item.history))
    return normalizeImportData(
      Array.isArray(item.bookmarks) ? item.bookmarks : [],
      choices.history && Array.isArray(item.history)
        ? item.history.map(historyRow)
        : [],
      choices,
    );
  if (Array.isArray(value))
    return normalizeImportData(
      [],
      choices.history ? value.map(historyRow) : [],
      choices,
    );
  throw new Error(
    'This JSON format is not recognized. Choose a Chrome/Firefox bookmark export, Takeout history, or a library JSON file.',
  );
}

function textContent(node: DefaultTreeAdapterTypes.Node): string {
  const pending = [node];
  let text = '';
  while (pending.length) {
    const child = pending.pop()!;
    if ('tagName' in child && ['script', 'style'].includes(child.tagName))
      continue;
    if ('value' in child) text += child.value;
    if ('childNodes' in child) pending.push(...[...child.childNodes].reverse());
  }
  return text;
}

function parseHtml(
  content: string,
  choices: BrowserImportSelection,
): BrowserImportData {
  const bookmarks: unknown[] = [];
  const pending: DefaultTreeAdapterTypes.Node[] = [parse(content)];
  while (pending.length) {
    const node = pending.pop()!;
    if ('tagName' in node && node.tagName === 'a') {
      const attributes = Object.fromEntries(
        node.attrs.map((attribute) => [attribute.name, attribute.value]),
      );
      bookmarks.push({
        url: attributes.href,
        title: textContent(node),
        createdAt: importTimestamp(attributes.add_date, 'seconds'),
      });
      if (bookmarks.length > MAX_ROWS)
        throw new Error(
          'This bookmark export is too large. Choose a smaller export.',
        );
    }
    if ('childNodes' in node) pending.push(...[...node.childNodes].reverse());
  }
  if (!bookmarks.length && !/NETSCAPE-Bookmark-file/i.test(content))
    throw new Error(
      'This HTML file does not contain a bookmark export. Export bookmarks as HTML from your browser.',
    );
  return normalizeImportData(bookmarks, [], choices);
}

function csvRows(content: string): string[][] {
  const rows: string[][] = [];
  let values: string[] = [],
    value = '',
    quoted = false;
  for (let i = 0; i < content.length; i++) {
    const character = content[i];
    if (character === '"') {
      if (quoted && content[i + 1] === '"') {
        value += '"';
        i++;
      } else quoted = !quoted;
    } else if (character === ',' && !quoted) {
      values.push(value);
      value = '';
    } else if ((character === '\n' || character === '\r') && !quoted) {
      if (character === '\r' && content[i + 1] === '\n') i++;
      values.push(value);
      if (values.some((cell) => cell.trim())) rows.push(values);
      values = [];
      value = '';
      if (rows.length > MAX_ROWS)
        throw new Error(
          'This history export is too large. Choose a smaller export.',
        );
    } else value += character;
  }
  if (quoted)
    throw new Error(
      'This CSV file contains an unfinished quoted field. Export the file again.',
    );
  values.push(value);
  if (values.some((cell) => cell.trim())) rows.push(values);
  return rows;
}

function parseCsv(
  content: string,
  choices: BrowserImportSelection,
): BrowserImportData {
  const rows = csvRows(content.replace(/^\ufeff/, ''));
  const headers = rows.shift() ?? [];
  const keys = headers.map((key) =>
    key.trim().toLowerCase().replace(/[ _-]/g, ''),
  );
  const url = keys.indexOf('url');
  const title = keys.indexOf('title');
  const time = keys.findIndex((key) =>
    [
      'lastvisited',
      'lastvisittime',
      'timestamp',
      'date',
      'time',
      'timeusec',
      'lastvisitdate',
    ].includes(key),
  );
  const count = keys.findIndex((key) => key === 'visitcount');
  if (url < 0 || time < 0)
    throw new Error(
      'History CSV needs a URL column and a visit date/time column (such as lastVisited).',
    );
  return normalizeImportData(
    [],
    rows.map((cells) => ({
      url: cells[url],
      title: cells[title],
      lastVisited: importTimestamp(
        cells[time],
        headers[time].trim().toLowerCase() === 'last_visit_time'
          ? 'chrome'
          : ['timeusec', 'lastvisitdate'].includes(keys[time])
            ? 'microseconds'
            : /^\d{10}$/.test(cells[time] ?? '')
              ? 'seconds'
              : 'milliseconds',
      ),
      visitCount: cells[count],
    })),
    choices,
  );
}

export function parseBrowserExport(
  content: string,
  format: 'html' | 'json' | 'csv',
  choices: BrowserImportSelection = { bookmarks: true, history: true },
): BrowserImportData {
  if (format === 'html') return parseHtml(content, choices);
  if (format === 'json') return parseJson(content, choices);
  return parseCsv(content, choices);
}
