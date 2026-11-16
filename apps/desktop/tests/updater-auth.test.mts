import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyPackagedGitLabUpdateAuth,
  applyUpdateAuthHeaders,
  gitLabAuthHeaders,
  parseUpdateAuthConfig,
} from '../src/main/updater/auth.ts';
import { SecretService, encryptSecrets } from '../src/main/services/secret-service.ts';

test('parseUpdateAuthConfig reads GitLab provider token from app-update yaml', () => {
  const config = parseUpdateAuthConfig(`
provider: gitlab
host: gitlab.example.test
projectId: "group/project"
token: "secret-token"
channel: latest
`);

  assert.deepEqual(config, {
    provider: 'gitlab',
    host: 'gitlab.example.test',
    projectId: 'group/project',
    token: 'secret-token',
    channel: 'latest',
  });
});

test('gitLabAuthHeaders uses private token header by default', () => {
  assert.deepEqual(gitLabAuthHeaders('secret-token'), {
    'PRIVATE-TOKEN': 'secret-token',
  });
});

test('gitLabAuthHeaders preserves bearer tokens as authorization', () => {
  assert.deepEqual(gitLabAuthHeaders('Bearer secret-token'), {
    authorization: 'Bearer secret-token',
  });
});

test('applyUpdateAuthHeaders merges token into existing updater request headers', () => {
  const updater = {
    requestHeaders: {
      accept: '*/*',
      'x-user-staging-id': 'abc',
    },
  };

  const result = applyUpdateAuthHeaders(updater, {
    provider: 'gitlab',
    token: 'secret-token',
  });

  assert.deepEqual(result, {
    configured: true,
    headerNames: ['PRIVATE-TOKEN'],
  });
  assert.deepEqual(updater.requestHeaders, {
    accept: '*/*',
    'x-user-staging-id': 'abc',
    'PRIVATE-TOKEN': 'secret-token',
  });
});

test('applyUpdateAuthHeaders skips non-GitLab providers', () => {
  const updater = { requestHeaders: null };
  const result = applyUpdateAuthHeaders(updater, {
    provider: 'generic',
    token: 'secret-token',
  });

  assert.deepEqual(result, { configured: false, reason: 'not_gitlab' });
  assert.equal(updater.requestHeaders, null);
});

test('applyPackagedGitLabUpdateAuth injects token from encrypted public secrets file', async () => {
  const key = Buffer.alloc(32, 4).toString('base64');
  const encrypted = encryptSecrets(
    { gitlab_update_token: 'secret-token' },
    key,
    { iv: Buffer.alloc(12, 9) },
  );
  const dir = mkdtempSync(join(tmpdir(), 'zod-update-secrets-'));
  try {
    const pointerPath = join(dir, 'app-secrets.json');
    writeFileSync(pointerPath, `${JSON.stringify({
      version: 1,
      secretsUrl: 'https://public.example.test/secrets/desktop-update.json',
      encryptionKey: key,
      keyEncoding: 'base64',
    })}\n`);
    const updater = { requestHeaders: null };
    const service = new SecretService({
      configPath: pointerPath,
      async fetch(url) {
        assert.equal(String(url), 'https://public.example.test/secrets/desktop-update.json');
        return new Response(JSON.stringify(encrypted), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const result = await applyPackagedGitLabUpdateAuth(updater, {
      configPath: join(dir, 'missing-app-update.yml'),
      secretService: service,
    });

    assert.deepEqual(result, {
      configured: true,
      headerNames: ['PRIVATE-TOKEN'],
    });
    assert.deepEqual(updater.requestHeaders, {
      'PRIVATE-TOKEN': 'secret-token',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SecretService writes only encrypted public secrets payload to cache', async () => {
  const key = Buffer.alloc(32, 6).toString('base64');
  const encrypted = encryptSecrets(
    {
      gitlab_update_token: 'secret-token',
      oss_access_key_secret: 'oss-access-key-secret',
    },
    key,
    { iv: Buffer.alloc(12, 7) },
  );
  const dir = mkdtempSync(join(tmpdir(), 'zod-update-secrets-cache-write-'));
  try {
    const pointerPath = join(dir, 'app-secrets.json');
    writeFileSync(pointerPath, `${JSON.stringify({
      version: 1,
      secretsUrl: 'https://public.example.test/secrets/desktop-update.json',
      encryptionKey: key,
      keyEncoding: 'base64',
    })}\n`);
    let cached: unknown = null;
    const service = new SecretService({
      configPath: pointerPath,
      now: () => 1234,
      payloadCache: {
        get: () => null,
        set: (entry) => {
          cached = entry;
        },
      },
      async fetch() {
        return new Response(JSON.stringify(encrypted), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    assert.equal(await service.getGitLabUpdateToken(), 'secret-token');
    assert.match(JSON.stringify(cached), /"fetchedAt":1234/);
    assert.doesNotMatch(JSON.stringify(cached), /secret-token/);
    assert.doesNotMatch(JSON.stringify(cached), /oss-access-key-secret/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SecretService falls back to cached encrypted public secrets when fetch fails', async () => {
  const key = Buffer.alloc(32, 7).toString('base64');
  const encrypted = encryptSecrets(
    {
      gitlab_update_token: 'secret-token',
      oss_endpoint_host: 'oss.example.test',
      oss_bucket: 'image-upload-bucket',
      oss_region: 'test-region',
      oss_access_key_id: 'oss-access-key-id',
      oss_access_key_secret: 'oss-access-key-secret',
    },
    key,
    { iv: Buffer.alloc(12, 6) },
  );
  const dir = mkdtempSync(join(tmpdir(), 'zod-update-secrets-cache-fallback-'));
  try {
    const secretsUrl = 'https://public.example.test/secrets/desktop-update.json';
    const pointerPath = join(dir, 'app-secrets.json');
    writeFileSync(pointerPath, `${JSON.stringify({
      version: 1,
      secretsUrl,
      encryptionKey: key,
      keyEncoding: 'base64',
    })}\n`);
    let fetchCount = 0;
    const service = new SecretService({
      configPath: pointerPath,
      now: () => 2_000,
      payloadCache: {
        get: () => ({ secretsUrl, fetchedAt: 1_000, payload: encrypted }),
        set: () => {
          throw new Error('cache should not be overwritten on fetch failure');
        },
      },
      async fetch() {
        fetchCount += 1;
        return new Response('unavailable', { status: 503, statusText: 'Unavailable' });
      },
    });

    assert.equal(await service.getGitLabUpdateToken(), 'secret-token');
    assert.equal(fetchCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SecretService ignores cached public secrets for a different URL', async () => {
  const key = Buffer.alloc(32, 8).toString('base64');
  const encrypted = encryptSecrets({ gitlab_update_token: 'cached-token' }, key, { iv: Buffer.alloc(12, 5) });
  const dir = mkdtempSync(join(tmpdir(), 'zod-update-secrets-cache-url-'));
  try {
    const pointerPath = join(dir, 'app-secrets.json');
    writeFileSync(pointerPath, `${JSON.stringify({
      version: 1,
      secretsUrl: 'https://public.example.test/secrets/desktop-update.json',
      encryptionKey: key,
      keyEncoding: 'base64',
    })}\n`);
    const service = new SecretService({
      configPath: pointerPath,
      now: () => 2_000,
      payloadCache: {
        get: () => ({
          secretsUrl: 'https://other.example.test/secrets/desktop-update.json',
          fetchedAt: 1_000,
          payload: encrypted,
        }),
        set: () => {},
      },
      async fetch() {
        return new Response('unavailable', { status: 503, statusText: 'Unavailable' });
      },
    });

    await assert.rejects(() => service.getGitLabUpdateToken(), /Secrets fetch failed: HTTP 503/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SecretService ignores expired cached public secrets', async () => {
  const key = Buffer.alloc(32, 9).toString('base64');
  const encrypted = encryptSecrets({ gitlab_update_token: 'cached-token' }, key, { iv: Buffer.alloc(12, 4) });
  const dir = mkdtempSync(join(tmpdir(), 'zod-update-secrets-cache-expired-'));
  try {
    const secretsUrl = 'https://public.example.test/secrets/desktop-update.json';
    const pointerPath = join(dir, 'app-secrets.json');
    writeFileSync(pointerPath, `${JSON.stringify({
      version: 1,
      secretsUrl,
      encryptionKey: key,
      keyEncoding: 'base64',
    })}\n`);
    const service = new SecretService({
      configPath: pointerPath,
      now: () => 5_000,
      cacheTtlMs: 1_000,
      payloadCache: {
        get: () => ({ secretsUrl, fetchedAt: 1_000, payload: encrypted }),
        set: () => {},
      },
      async fetch() {
        return new Response('unavailable', { status: 503, statusText: 'Unavailable' });
      },
    });

    await assert.rejects(() => service.getGitLabUpdateToken(), /Secrets fetch failed: HTTP 503/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SecretService times out a hung secrets fetch', async () => {
  const key = Buffer.alloc(32, 4).toString('base64');
  const dir = mkdtempSync(join(tmpdir(), 'zod-update-secrets-timeout-'));
  try {
    const pointerPath = join(dir, 'app-secrets.json');
    writeFileSync(pointerPath, `${JSON.stringify({
      version: 1,
      secretsUrl: 'https://public.example.test/secrets/desktop-update.json',
      encryptionKey: key,
      keyEncoding: 'base64',
    })}\n`);
    const service = new SecretService({
      configPath: pointerPath,
      timeoutMs: 1,
      fetch: async (_url, init) => await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      }),
    });

    await assert.rejects(
      () => service.getSecrets(),
      /Secrets fetch timed out after 1ms/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default secrets download uses Ky and keeps decryption intact', async (t) => {
  const original = globalThis.fetch;
  const key = Buffer.alloc(32, 5).toString('base64');
  const encrypted = encryptSecrets({ gitlab_update_token: 'fixture-token' }, key);
  const dir = mkdtempSync(join(tmpdir(), 'zod-default-secret-http-'));
  const configPath = join(dir, 'pointer.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1, secretsUrl: 'https://public.example.test/secrets.json',
    encryptionKey: key, keyEncoding: 'base64',
  }));
  globalThis.fetch = async (input, init) => {
    assert.ok(input instanceof Request, 'Ky should construct the request');
    const request = new Request(input, init);
    assert.equal(request.url, 'https://public.example.test/secrets.json');
    assert.equal(request.headers.get('Authorization'), null);
    return new Response(JSON.stringify(encrypted));
  };
  t.after(() => { globalThis.fetch = original; rmSync(dir, { recursive: true, force: true }); });
  assert.equal(await new SecretService({ configPath }).getGitLabUpdateToken(), 'fixture-token');
});
