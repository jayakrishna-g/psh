import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

import { createDesktopFetch, desktopHttp, isLoopbackUrl } from '../src/main/net/desktop-fetch.ts';

import { configureRuntimeAuthToken } from 'cairnly-runtime-bindings/runtime-auth';

// ── Routing ─────────────────────────────────────────────────────────────────

test('loopback targets are recognised in every spelling the app uses', () => {
  for (const url of [
    'http://127.0.0.1:7000/health',
    'http://localhost:5173/',
    'http://[::1]:7000/api',
    'http://127.0.0.5:9/x',
    'http://runtime.localhost/',
    new URL('http://127.0.0.1:7000/'),
    new Request('http://localhost:7000/'),
  ]) {
    assert.equal(isLoopbackUrl(url), true, String(url));
  }
  for (const url of [
    'https://project.supabase.example/auth/v1/user',
    'https://localhost.evil.example/',
    'https://127.0.0.1.nip.io/',
    'not a url',
  ]) {
    assert.equal(isLoopbackUrl(url), false, String(url));
  }
});

test('remote requests ride Chromium; loopback stays on Node', async () => {
  const seen: Array<[string, string]> = [];
  const desktopFetch = createDesktopFetch({
    nodeFetch: async (input) => {
      seen.push(['node', String(input)]);
      return new Response('node');
    },
    chromiumFetch: async () => async (input) => {
      seen.push(['chromium', String(input)]);
      return new Response('chromium');
    },
  });

  assert.equal(await (await desktopFetch('https://project.supabase.example/auth/v1/user')).text(), 'chromium');
  assert.equal(await (await desktopFetch('http://127.0.0.1:7000/health')).text(), 'node');
  assert.deepEqual(seen, [
    ['chromium', 'https://project.supabase.example/auth/v1/user'],
    ['node', 'http://127.0.0.1:7000/health'],
  ]);
});

test('init options reach whichever stack serves the request', async () => {
  const received: RequestInit[] = [];
  const desktopFetch = createDesktopFetch({
    nodeFetch: async () => new Response(''),
    chromiumFetch: async () => async (_input, init) => {
      received.push(init ?? {});
      return new Response('');
    },
  });
  const signal = AbortSignal.timeout(10_000);
  await desktopFetch('https://gateway.test/client-manifest', {
    headers: { Authorization: 'Bearer t' },
    signal,
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].signal, signal);
  assert.deepEqual(received[0].headers, { Authorization: 'Bearer t' });
});

test('before Chromium is available a remote request falls back to Node, warning once', async () => {
  const warned: string[] = [];
  let nodeCalls = 0;
  const desktopFetch = createDesktopFetch({
    nodeFetch: async () => {
      nodeCalls += 1;
      return new Response('node');
    },
    chromiumFetch: async () => null,
    onNodeFallback: (url) => warned.push(url),
  });

  await desktopFetch('https://gateway.test/a');
  await desktopFetch('https://gateway.test/b');

  assert.equal(nodeCalls, 2);
  assert.deepEqual(warned, ['https://gateway.test/a']);
});

// ── Policy: no bare fetch in the main process ───────────────────────────────

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      yield* sourceFiles(path);
    } else if (/\.(ts|tsx|mts|cts)$/.test(entry) && !/\.test\./.test(entry)) {
      yield path;
    }
  }
}

function rawFetchReferences(source: string): number[] {
  const file = ts.createSourceFile('caller.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const lines: number[] = [];
  function visit(node: ts.Node) {
    if (ts.isElementAccessExpression(node) && ['globalThis', 'window', 'self'].includes(node.expression.getText(file))
      && node.argumentExpression && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === 'fetch') {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    if (ts.isIdentifier(node) && node.text === 'fetch') {
      const parent = node.parent;
      const typeOnly = ts.isTypeQueryNode(parent);
      const property = (ts.isPropertySignature(parent) || ts.isPropertyAssignment(parent)) && parent.name === node;
      const injected = ts.isPropertyAccessExpression(parent) && parent.name === node
        && !['globalThis', 'window', 'self'].includes(parent.expression.getText(file));
      if (!typeOnly && !property && !injected) lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return lines;
}

test('the audit detects captured and qualified fetch defaults, not just calls', () => {
  assert.equal(rawFetchReferences('const f = fetch;').length, 1);
  assert.equal(rawFetchReferences("const f = globalThis['fetch'];").length, 1);
  assert.equal(rawFetchReferences('const f = deps.fetch ?? globalThis.fetch;').length, 1);
  assert.equal(rawFetchReferences('function f(impl: typeof fetch = fetch) {}').length, 1);
  assert.deepEqual(rawFetchReferences('type F = typeof fetch; const f = deps.fetch; // fetch()'), []);
});

test('desktop and shared bindings use the configured HTTP boundary', () => {
  const stack = join(import.meta.dirname, '..', '..', '..');
  const boundary = new Set([
    'apps/desktop/src/main/net/desktop-fetch.ts',
    'packages/runtime-bindings/src/core/http.ts',
  ]);
  const offenders: string[] = [];
  for (const root of ['apps/desktop/src', 'packages/runtime-bindings/src']) {
    for (const file of sourceFiles(join(stack, root))) {
      const path = relative(stack, file);
      if (boundary.has(path)) continue;
      const source = readFileSync(file, 'utf8');
      for (const line of rawFetchReferences(source)) offenders.push(`${path}:${line}`);
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      for (const statement of parsed.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const imported = statement.moduleSpecifier.text;
        if (['axios', 'node-fetch', 'undici', 'http', 'https', 'node:http', 'node:https'].includes(imported)
          && !['apps/desktop/src/main/ssh/host-relay.ts', 'apps/desktop/src/main/updater/auth.ts'].includes(path)) {
          offenders.push(`${path}: unmanaged HTTP import ${imported}`);
        }
        if (imported === 'ky' && !['packages/runtime-bindings/src/runtime-api/api.ts'].includes(path)) {
          offenders.push(`${path}: Ky must be configured through the HTTP boundary`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [], 'Use the shared HTTP client; only the transport boundary may capture native fetch.');
});

test('Ky authentication survives desktop routing without leaking credentials or retrying errors', async (t) => {
  const local = 'http://127.0.0.1:51009';
  const remote = 'https://runtime.example';
  for (const origin of [local, remote]) configureRuntimeAuthToken('runtime-fixture', origin);
  t.after(() => {
    for (const origin of [local, remote]) configureRuntimeAuthToken(null, origin);
  });
  const calls: Array<{ stack: string; request: Request }> = [];
  const record = (stack: string): typeof fetch => async (input, init) => {
    calls.push({ stack, request: new Request(input, init) });
    return new Response('unavailable', { status: 503 });
  };
  const client = desktopHttp.extend({ fetch: createDesktopFetch({
    nodeFetch: record('node'),
    chromiumFetch: async () => record('chromium'),
  }) });
  for (const origin of [local, remote, 'https://installer.example']) {
    const response = await client(`${origin}/api`, {
      method: 'POST', body: 'payload', headers: { Authorization: 'Bearer external' },
    });
    assert.equal(response.status, 503);
  }
  assert.deepEqual(calls.map(({ stack }) => stack), ['node', 'chromium', 'chromium']);
  for (const { request } of calls.slice(0, 2)) {
    assert.equal(request.headers.get('Authorization'), 'Bearer runtime-fixture');
    assert.ok(request.headers.get('X-Cairnly-Client-Name'));
    assert.equal(await request.text(), 'payload');
  }
  assert.equal(calls[2].request.headers.get('Authorization'), 'Bearer external');
  assert.equal(calls[2].request.headers.get('X-Cairnly-Client-Name'), null);
});
