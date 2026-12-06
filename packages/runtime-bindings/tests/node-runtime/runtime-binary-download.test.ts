import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { downloadRuntimeBinary } from '../../src/node-runtime/runtime-binary-download.js';

const BYTES = Buffer.from('fake-runtime-binary-bytes');
const SHA = createHash('sha256').update(BYTES).digest('hex');

function okFetch(bytes: Buffer): typeof fetch {
  return (async () => new Response(new Uint8Array(bytes), { status: 200 })) as unknown as typeof fetch;
}

test('downloadRuntimeBinary installs the binary when sha256 (and size) match', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-rt-dl-ok-'));
  try {
    const dest = join(dir, 'nested', 'cairnly-local-runtime');
    await downloadRuntimeBinary({
      url: 'https://vault.example/cairnly-local-runtime',
      sha256: SHA,
      size: BYTES.length,
      destPath: dest,
      fetchImpl: okFetch(BYTES),
    });
    assert.equal(existsSync(dest), true);
    assert.deepEqual(readFileSync(dest), BYTES);
    assert.equal(existsSync(`${dest}.partial`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadRuntimeBinary requests artifact bytes instead of a browser HTML page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-rt-dl-browser-'));
  try {
    const dest = join(dir, 'runtime');
    const fetchImpl = (async (_input, init) => {
      const machineClient = new Headers(init?.headers).get('user-agent')?.startsWith('Cairnly-Runtime-Downloader/');
      return new Response(machineClient ? BYTES : '<html><title>JFrog</title></html>');
    }) as typeof fetch;
    await downloadRuntimeBinary({
      url: 'https://vault.example/runtime', sha256: SHA, size: BYTES.length,
      destPath: dest, fetchImpl,
    });
    assert.deepEqual(readFileSync(dest), BYTES);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadRuntimeBinary rejects a sha256 mismatch and leaves no file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-rt-dl-sha-'));
  try {
    const dest = join(dir, 'cairnly-local-runtime');
    await assert.rejects(
      () => downloadRuntimeBinary({
        url: 'https://vault.example/x',
        sha256: 'deadbeef',
        destPath: dest,
        fetchImpl: okFetch(BYTES),
      }),
      /sha256 mismatch/,
    );
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(`${dest}.partial`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadRuntimeBinary rejects a size mismatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-rt-dl-size-'));
  try {
    const dest = join(dir, 'cairnly-local-runtime');
    await assert.rejects(
      () => downloadRuntimeBinary({
        url: 'https://vault.example/x',
        sha256: SHA,
        size: BYTES.length + 1,
        destPath: dest,
        fetchImpl: okFetch(BYTES),
      }),
      /size mismatch/,
    );
    assert.equal(existsSync(dest), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadRuntimeBinary throws on an HTTP failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairnly-rt-dl-http-'));
  try {
    const dest = join(dir, 'cairnly-local-runtime');
    const failFetch = (async () =>
      new Response('nope', { status: 404, statusText: 'Not Found' })) as unknown as typeof fetch;
    await assert.rejects(
      () => downloadRuntimeBinary({
        url: 'https://vault.example/missing',
        sha256: SHA,
        destPath: dest,
        fetchImpl: failFetch,
      }),
      /HTTP 404/,
    );
    assert.equal(existsSync(dest), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
