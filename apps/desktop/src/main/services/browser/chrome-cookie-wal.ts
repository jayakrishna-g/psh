/**
 * Apply a SQLite Write-Ahead Log to a database image.
 *
 * A running Chrome keeps recent cookie writes in `Cookies-wal`, checkpointing
 * into the main file only periodically — so a copy of the main file alone can
 * be almost empty. Full SQLite bindings (rusqlite, go-sqlite3, Python's sqlite3)
 * replay the WAL transparently, but sql.js uses an in-memory VFS with no WAL
 * support. So we do the checkpoint ourselves: overlay the committed WAL pages
 * onto the page image and hand the merged buffer to sql.js.
 *
 * Format: https://www.sqlite.org/fileformat2.html#walformat — a 32-byte header
 * then frames of (24-byte frame-header + one page). We trust the salt markers
 * and commit records for transaction boundaries; page checksums are not
 * re-verified (a torn/corrupt copy simply yields fewer usable cookies, never a
 * crash).
 */

const WAL_MAGIC_BE = 0x377f0682;
const WAL_MAGIC_LE = 0x377f0683;
const WAL_HEADER_SIZE = 32;
const FRAME_HEADER_SIZE = 24;

/**
 * Return a database image with the WAL's committed pages applied. Falls back to
 * the untouched main image when the WAL is absent, empty, or unrecognizable.
 */
export function checkpointWal(mainDb: Buffer, wal: Buffer | null): Buffer {
  if (!wal || wal.length < WAL_HEADER_SIZE) return mainDb;

  const magic = wal.readUInt32BE(0);
  if (magic !== WAL_MAGIC_BE && magic !== WAL_MAGIC_LE) return mainDb;

  // Page size: a stored value of 1 means 65536 (SQLite's convention).
  const rawPageSize = wal.readUInt32BE(8);
  const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return mainDb;

  const salt1 = wal.readUInt32BE(16);
  const salt2 = wal.readUInt32BE(20);
  const frameSize = FRAME_HEADER_SIZE + pageSize;

  // Committed pages (page number -> latest committed content) and the database
  // size recorded by the most recent commit frame.
  const committed = new Map<number, Buffer>();
  let pending = new Map<number, Buffer>();
  let dbSizePages = 0;

  for (let offset = WAL_HEADER_SIZE; offset + frameSize <= wal.length; offset += frameSize) {
    // Frames from an older WAL generation carry stale salts; stop at the first
    // mismatch rather than replaying leftovers past the current log.
    if (wal.readUInt32BE(offset + 8) !== salt1 || wal.readUInt32BE(offset + 12) !== salt2) {
      break;
    }
    const pageNumber = wal.readUInt32BE(offset);
    const commitSize = wal.readUInt32BE(offset + 4);
    const page = wal.subarray(offset + FRAME_HEADER_SIZE, offset + frameSize);
    pending.set(pageNumber, page);

    if (commitSize !== 0) {
      // Commit frame: everything since the last commit is now durable.
      for (const [number, content] of pending) committed.set(number, content);
      pending = new Map();
      dbSizePages = commitSize;
    }
  }

  if (committed.size === 0) return mainDb;

  const highestPage = Math.max(...committed.keys());
  const pagesInResult = dbSizePages || Math.max(highestPage, Math.floor(mainDb.length / pageSize));
  const merged = Buffer.alloc(Math.max(mainDb.length, pagesInResult * pageSize));
  mainDb.copy(merged);
  for (const [pageNumber, content] of committed) {
    content.copy(merged, (pageNumber - 1) * pageSize);
  }
  // A commit frame also records the authoritative page count; trim any pages
  // the transaction dropped (e.g. after a VACUUM).
  return dbSizePages ? merged.subarray(0, dbSizePages * pageSize) : merged;
}
