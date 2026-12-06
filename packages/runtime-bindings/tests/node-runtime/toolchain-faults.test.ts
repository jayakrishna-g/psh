import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import * as tar from 'tar';
import { ArtifactDownloader } from '../../src/node-runtime/toolchain/artifact-downloader.js';
import { ToolchainInventory } from '../../src/node-runtime/toolchain/inventory.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-install-fault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'git'), '#!/bin/sh\necho fixture\n', { mode: 0o755 });
  const archivePath = join(root, 'payload.tar.gz');
  await tar.c({ cwd: source, file: archivePath, gzip: true }, ['git']);
  const artifact = await readFile(archivePath);
  const manifest = { name: 'git', version: '1.0.0', files: [{ platform: 'darwin', arch: 'arm64',
    url: 'archives/git.tar.gz', sha256: createHash('sha256').update(artifact).digest('hex'),
    size: artifact.byteLength, archiveType: 'tar.gz' }] };
  const runtimeHome = join(root, 'runtime');
  const requests: string[] = [];
  const fetch: typeof globalThis.fetch = async input => {
    const url = String(input); requests.push(url);
    return url.endsWith('.json') ? Response.json(manifest) : new Response(artifact);
  };
  return { root, runtimeHome, artifact, manifest, requests, fetch,
    create: (overrides: Partial<ConstructorParameters<typeof ArtifactDownloader>[0]> = {}) =>
      new ArtifactDownloader({ baseUrl: 'https://fixture.invalid', runtimeHome,
        target: 'darwin-arm64', fetch, ...overrides }) };
}

async function assertUnpublished(runtimeHome: string) {
  assert.equal(await ToolchainInventory.atRuntimeHome(runtimeHome).getEntry('git'), null);
  assert.equal(existsSync(join(runtimeHome, 'toolchain/versions/git/1.0.0')), false);
  if (existsSync(runtimeHome)) {
    const entries = await readdir(runtimeHome, { recursive: true });
    assert.equal(entries.some(path => path.endsWith('.part') || path.includes('.staging')), false);
  }
}

test('cancellation before publishing never marks an extracted tool installed', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  await assert.rejects(f.create().ensure({ name: 'git', version: '1.0.0', signal: controller.signal,
    onProgress: event => { if (event.phase === 'publishing') controller.abort(); } }), /cancel|abort/i);
  await assertUnpublished(f.runtimeHome);
});

for (const field of ['name', 'version'] as const) {
  test(`installer rejects a manifest for a different ${field} before downloading`, async t => {
    const f = await fixture(t);
    f.manifest[field] = 'wrong-release';
    await assert.rejects(f.create().ensure({ name: 'git', version: '1.0.0' }), /manifest.*invalid/i);
    assert.equal(f.requests.length, 1);
    await assertUnpublished(f.runtimeHome);
  });
}

for (const status of [401, 403]) {
  test(`artifact authentication failure ${status} is terminal and leaves no installation`, async t => {
    const f = await fixture(t);
    let calls = 0;
    await assert.rejects(f.create({ fetch: async () => { calls++; return new Response('', { status }); } })
      .ensure({ name: 'git', version: '1.0.0' }), { name: 'ArtifactRepoUnauthorizedError' });
    assert.equal(calls, 1);
    await assertUnpublished(f.runtimeHome);
  });
}

test('HTML returned as a successful manifest is refused before extraction', async t => {
  const f = await fixture(t);
  await assert.rejects(f.create({ fetch: async () => new Response('<html>login</html>') })
    .ensure({ name: 'git', version: '1.0.0' }), { name: 'ManifestInvalidError' });
  await assertUnpublished(f.runtimeHome);
});

test('a missing platform is reported without fetching another platform artifact', async t => {
  const f = await fixture(t);
  await assert.rejects(f.create({ target: 'win32-x64' }).ensure({ name: 'git', version: '1.0.0' }),
    { name: 'ManifestMissingPlatformError' });
  assert.equal(f.requests.length, 1);
  await assertUnpublished(f.runtimeHome);
});

test('checksum mismatch never publishes bytes even when the size matches', async t => {
  const f = await fixture(t);
  f.manifest.files[0]!.sha256 = '0'.repeat(64);
  await assert.rejects(f.create().ensure({ name: 'git', version: '1.0.0' }), { name: 'ChecksumMismatchError' });
  await assertUnpublished(f.runtimeHome);
});

test('a truncated download is bounded, cleaned up, and retryable on the next installation', async t => {
  const f = await fixture(t);
  let attempts = 0;
  const downloader = f.create({ fetch: async (input, init) => {
    if (String(input).endsWith('.json')) return f.fetch(input, init);
    attempts++;
    return new Response(f.artifact.subarray(0, f.artifact.length - 1));
  } });
  await assert.rejects(downloader.ensure({ name: 'git', version: '1.0.0' }), { name: 'NetworkPartialError' });
  assert.equal(attempts, 3);
  await assertUnpublished(f.runtimeHome);
  assert.equal((await f.create().ensure({ name: 'git', version: '1.0.0' })).status, 'installed');
});

test('transient manifest failure retries and publishes only a verified archive', async t => {
  const f = await fixture(t);
  let failures = 0;
  const downloader = f.create({ fetch: async (input, init) => {
    if (String(input).endsWith('.json') && failures++ === 0) return new Response('', { status: 503 });
    return f.fetch(input, init);
  } });
  assert.equal((await downloader.ensure({ name: 'git', version: '1.0.0' })).status, 'installed');
  assert.equal(failures, 2);
  assert.equal((await ToolchainInventory.atRuntimeHome(f.runtimeHome).getEntry('git'))?.sha256,
    f.manifest.files[0]!.sha256);
});

for (const [code, name] of [['ENOSPC', 'DiskFullError'], ['EACCES', 'PermissionDeniedError']]) {
  test(`extraction ${code} is classified and cannot poison the install inventory`, async t => {
    const f = await fixture(t);
    await assert.rejects(f.create().ensure({ name: 'git', version: '1.0.0',
      extract: async (_, staging) => {
        await writeFile(join(staging, 'partial-file'), 'partial bytes');
        throw Object.assign(new Error('filesystem fault'), { code });
      } }), { name });
    await assertUnpublished(f.runtimeHome);
  });
}

test('cancelling a download closes the response body and removes partial bytes', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  let bodyCancelled = false;
  const downloader = f.create({ fetch: async (input, init) => {
    if (String(input).endsWith('.json')) return f.fetch(input, init);
    return new Response(new ReadableStream<Uint8Array>({
      start(stream) { stream.enqueue(f.artifact.subarray(0, 8)); },
      cancel() { bodyCancelled = true; },
    }));
  } });
  await assert.rejects(downloader.ensure({ name: 'git', version: '1.0.0', signal: controller.signal,
    onProgress: event => { if (event.phase === 'downloading' && event.bytes > 0) controller.abort(); } }));
  assert.equal(bodyCancelled, true, 'cancellation must release the HTTP response stream');
  await assertUnpublished(f.runtimeHome);
});

test('an idle artifact stream exhausts bounded retries and cancels every HTTP body', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  let cancelled = 0;
  const downloader = f.create({ timeouts: { idleMs: 20 }, fetch: async (input, init) => {
    if (String(input).endsWith('.json')) return f.fetch(input, init);
    return new Response(new ReadableStream({ cancel() { cancelled++; } }));
  } });
  await assert.rejects(downloader.ensure({ name: 'git', version: '1.0.0' }), { name: 'ArtifactRepoUnreachableError' });
  assert.equal(cancelled, 3);
  await assertUnpublished(f.runtimeHome);
});

test('a hung manifest request has a deadline and bounded retries', { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  let attempts = 0;
  const downloader = f.create({ timeouts: { manifestMs: 20 }, fetch: async (_, init) => {
    attempts++;
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  } });
  await assert.rejects(downloader.ensure({ name: 'git', version: '1.0.0' }), { name: 'ArtifactRepoUnreachableError' });
  assert.equal(attempts, 3);
  await assertUnpublished(f.runtimeHome);
});

test('manifest deadline also covers a response whose headers arrive but body stalls', async t => {
  const f = await fixture(t);
  let bodyController!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const downloader = f.create({ timeouts: { manifestMs: 20 }, fetch: async () =>
    new Response(new ReadableStream<Uint8Array>({
      start(controller) { bodyController = controller; controller.enqueue(new TextEncoder().encode('{')); },
      cancel() { cancelled = true; },
    })) });
  const result = downloader.ensure({ name: 'git', version: '1.0.0' }).then(() => 'installed', error => error);
  const timer = new AbortController();
  try {
    const observation = await Promise.race([result,
      import('node:timers/promises').then(({ setTimeout }) => setTimeout(500, 'body still stalled', { signal: timer.signal }))]);
    assert.equal(observation.name, 'ArtifactRepoUnreachableError');
    assert.equal(cancelled, true);
  } finally {
    timer.abort();
    if (!cancelled) bodyController.error(new Error('fixture cleanup'));
    await result;
  }
  await assertUnpublished(f.runtimeHome);
});

for (const phase of ['manifest', 'artifact']) {
  test(`${phase} authentication failure releases its response body`, async t => {
    const f = await fixture(t);
    let cancelled = false;
    const downloader = f.create({ fetch: async (input, init) => {
      if (phase === 'artifact' && String(input).endsWith('.json')) return f.fetch(input, init);
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 403 });
    } });
    await assert.rejects(downloader.ensure({ name: 'git', version: '1.0.0' }), { name: 'ArtifactRepoUnauthorizedError' });
    assert.equal(cancelled, true);
    await assertUnpublished(f.runtimeHome);
  });
}
