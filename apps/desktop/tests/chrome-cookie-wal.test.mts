import assert from 'node:assert/strict';
import test from 'node:test';

import { checkpointWal } from '../src/main/services/browser/chrome-cookie-wal.ts';

const PAGE = 512;
const SALT1 = 0x11111111;
const SALT2 = 0x22222222;

function page(fill: string): Buffer {
  return Buffer.alloc(PAGE, fill.charCodeAt(0));
}

function mainDb(...fills: string[]): Buffer {
  return Buffer.concat(fills.map(page));
}

type Frame = { page: number; commit: number; data: Buffer; salt1?: number; salt2?: number };

function buildWal(frames: Frame[]): Buffer {
  const header = Buffer.alloc(32);
  header.writeUInt32BE(0x377f0682, 0); // magic (big-endian checksums)
  header.writeUInt32BE(3007000, 4); // format version
  header.writeUInt32BE(PAGE, 8);
  header.writeUInt32BE(0, 12); // checkpoint sequence
  header.writeUInt32BE(SALT1, 16);
  header.writeUInt32BE(SALT2, 20);
  // checksums (offsets 24/28) are intentionally left zero — the reader ignores them.
  const parts = [header];
  for (const frame of frames) {
    const fh = Buffer.alloc(24);
    fh.writeUInt32BE(frame.page, 0);
    fh.writeUInt32BE(frame.commit, 4);
    fh.writeUInt32BE(frame.salt1 ?? SALT1, 8);
    fh.writeUInt32BE(frame.salt2 ?? SALT2, 12);
    parts.push(fh, frame.data);
  }
  return Buffer.concat(parts);
}

function pageAt(db: Buffer, index: number): string {
  return String.fromCharCode(db[index * PAGE]);
}

test('checkpointWal returns the main image untouched when there is no WAL', () => {
  const main = mainDb('A', 'B');
  assert.equal(checkpointWal(main, null), main);
  assert.equal(checkpointWal(main, Buffer.alloc(4)), main);
});

test('checkpointWal overlays committed pages and extends the database', () => {
  const main = mainDb('A', 'B');
  // Two frames in one transaction, committed by the second (db size = 3 pages).
  const wal = buildWal([
    { page: 2, commit: 0, data: page('X') },
    { page: 3, commit: 3, data: page('Y') },
  ]);
  const merged = checkpointWal(main, wal);
  assert.equal(merged.length, 3 * PAGE);
  assert.equal(pageAt(merged, 0), 'A');
  assert.equal(pageAt(merged, 1), 'X');
  assert.equal(pageAt(merged, 2), 'Y');
});

test('checkpointWal drops an uncommitted trailing transaction', () => {
  const main = mainDb('A');
  const wal = buildWal([{ page: 2, commit: 0, data: page('X') }]);
  // No commit frame -> nothing durable -> main returned unchanged.
  assert.equal(checkpointWal(main, wal), main);
});

test('checkpointWal stops at a frame from an older WAL generation', () => {
  const main = mainDb('A', 'B');
  const wal = buildWal([
    { page: 1, commit: 1, data: page('X') },
    { page: 2, commit: 2, data: page('Y'), salt1: 0xdeadbeef },
  ]);
  const merged = checkpointWal(main, wal);
  // First transaction applied (db size 1); the stale-salt frame is ignored.
  assert.equal(merged.length, 1 * PAGE);
  assert.equal(pageAt(merged, 0), 'X');
});

test('checkpointWal truncates to the committed page count (e.g. after VACUUM)', () => {
  const main = mainDb('A', 'B', 'C');
  const wal = buildWal([{ page: 1, commit: 1, data: page('Z') }]);
  const merged = checkpointWal(main, wal);
  assert.equal(merged.length, 1 * PAGE);
  assert.equal(pageAt(merged, 0), 'Z');
});
