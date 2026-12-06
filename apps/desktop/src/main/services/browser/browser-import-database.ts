import { copyFile, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import initSqlJs, { type SqlJsStatic } from 'sql.js';
import type {
  BrowserImportData,
  BrowserImportSelection,
} from '../../../shared/browser-import-types.js';
import { checkpointWal } from './chrome-cookie-wal.js';
import {
  importTimestamp,
  normalizeImportData,
} from './browser-import-parsers.js';

const require = createRequire(import.meta.url);
const MAX_DATABASE_BYTES = 256 * 1024 * 1024;
let sqlPromise: Promise<SqlJsStatic> | null = null;
function sql() {
  sqlPromise ??= (async () => {
    const wasm = await readFile(
      join(dirname(require.resolve('sql.js')), 'sql-wasm.wasm'),
    );
    return initSqlJs({
      wasmBinary: wasm.buffer.slice(
        wasm.byteOffset,
        wasm.byteOffset + wasm.byteLength,
      ),
    });
  })().catch((error) => {
    sqlPromise = null;
    throw error;
  });
  return sqlPromise;
}

async function signature(path: string, wal = false): Promise<string> {
  try {
    const handle = await open(path, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_DATABASE_BYTES)
        throw new Error(
          'This browser database is too large. Use a smaller history export.',
        );
      const header = Buffer.alloc(32);
      await handle.read(header, 0, header.length, 0);
      return `${info.size}:${info.mtimeMs}:${wal ? header.toString('hex') : ''}`;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (wal && (error as NodeJS.ErrnoException).code === 'ENOENT')
      return 'none';
    throw error;
  }
}

async function snapshot(source: string, destination: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = await signature(source);
    const beforeWal = await signature(`${source}-wal`, true);
    await copyFile(source, destination);
    if (beforeWal !== 'none') {
      try {
        await copyFile(`${source}-wal`, `${destination}-wal`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    } else await rm(`${destination}-wal`, { force: true });
    const afterWal = await signature(`${source}-wal`, true);
    const after = await signature(source);
    if (before === after && beforeWal === afterWal) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error(
    'The browser database changed while it was being copied. Close that browser and try again.',
  );
}

function boundedCheckpoint(main: Buffer, wal: Buffer | null): Buffer {
  if (!wal?.length) return main;
  if (
    wal.length < 32 ||
    ![0x377f0682, 0x377f0683].includes(wal.readUInt32BE(0))
  )
    throw new Error(
      'The browser history log is incomplete. Close that browser and try again.',
    );
  const raw = wal.readUInt32BE(8);
  const pageSize = raw === 1 ? 65536 : raw;
  if (pageSize < 512 || pageSize > 65536 || pageSize & (pageSize - 1))
    throw new Error('The browser history log has an invalid page size.');
  // A selected database is untrusted input. Bound WAL page/commit sizes before
  // the shared checkpoint utility allocates or copies a page image.
  for (
    let offset = 32;
    offset + 24 + pageSize <= wal.length;
    offset += 24 + pageSize
  ) {
    if (
      wal.readUInt32BE(offset + 8) !== wal.readUInt32BE(16) ||
      wal.readUInt32BE(offset + 12) !== wal.readUInt32BE(20)
    )
      break;
    const page = wal.readUInt32BE(offset);
    const commit = wal.readUInt32BE(offset + 4);
    if (
      !page ||
      page * pageSize > MAX_DATABASE_BYTES ||
      commit * pageSize > MAX_DATABASE_BYTES
    )
      throw new Error(
        'This browser history log is too large or invalid. Choose a smaller export.',
      );
  }
  return checkpointWal(main, wal);
}

/** Read a disposable DB/WAL snapshot; never open or checkpoint the source database. */
export async function readBrowserDatabase(
  path: string,
  selection: BrowserImportSelection,
): Promise<BrowserImportData> {
  const temporary = await mkdtemp(join(tmpdir(), 'cairnly-browser-import-'));
  try {
    const copy = join(temporary, 'data.sqlite');
    await snapshot(path, copy);
    if ((await stat(copy)).size > MAX_DATABASE_BYTES)
      throw new Error(
        'This browser database is too large. Choose a smaller export.',
      );
    const main = await readFile(copy);
    const wal = await readFile(`${copy}-wal`).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    const SQL = await sql();
    const database = new SQL.Database(boundedCheckpoint(main, wal));
    try {
      const tables = new Set(
        database
          .exec("SELECT name FROM sqlite_master WHERE type='table'")[0]
          ?.values.map((value) => value[0]),
      );
      const rows = (query: string) => {
        const result = database.exec(query)[0];
        return (
          result?.values.map((values) =>
            Object.fromEntries(
              result.columns.map((name, index) => [name, values[index]]),
            ),
          ) ?? []
        );
      };
      if (tables.has('urls')) {
        const history = selection.history
          ? rows(
              'SELECT url, title, last_visit_time, visit_count FROM urls WHERE last_visit_time > 0 ORDER BY last_visit_time DESC LIMIT 100001',
            ).map((item) => ({
              url: item.url,
              title: item.title,
              lastVisited: importTimestamp(item.last_visit_time, 'chrome'),
              visitCount: item.visit_count,
            }))
          : [];
        return normalizeImportData([], history);
      }
      if (tables.has('moz_places')) {
        const bookmarks =
          selection.bookmarks && tables.has('moz_bookmarks')
            ? rows(
                'SELECT p.url, b.title, b.dateAdded FROM moz_bookmarks b JOIN moz_places p ON p.id=b.fk WHERE b.type=1 ORDER BY b.position, b.id LIMIT 100001',
              ).map((item) => ({
                url: item.url,
                title: item.title,
                createdAt: importTimestamp(item.dateAdded, 'microseconds'),
              }))
            : [];
        const history = selection.history
          ? rows(
              'SELECT url, title, last_visit_date, visit_count FROM moz_places WHERE last_visit_date > 0 ORDER BY last_visit_date DESC LIMIT 100001',
            ).map((item) => ({
              url: item.url,
              title: item.title,
              lastVisited: importTimestamp(
                item.last_visit_date,
                'microseconds',
              ),
              visitCount: item.visit_count,
            }))
          : [];
        return normalizeImportData(bookmarks, history);
      }
      throw new Error(
        'This database does not contain supported Chrome or Firefox browsing data.',
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
