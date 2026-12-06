import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { RuntimeError } from '../../src/runtime-api/api.js';
import {
  describeHandoffProject,
  exportHandoffFiles,
  importChatHandoff,
  importHandoffFiles,
  planHandoffDestination,
} from '../../src/workspace/handoff.js';

type Received = { method: string; url: string; contentType?: string; body: Buffer };

async function withServer(
  handler: (request: Received, response: ServerResponse) => void,
  run: (url: string, received: Received[]) => Promise<void>,
): Promise<void> {
  const received: Received[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const entry = {
        method: request.method ?? '',
        url: request.url ?? '',
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks),
      };
      received.push(entry);
      handler(entry, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, received);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

test('archives stream from one Runtime into another without buffering', async () => {
  const archive = Buffer.from(Array.from({ length: 200_000 }, (_, index) => index % 251));
  await withServer((request, response) => {
    if (request.url.endsWith('/handoff/files') && request.method === 'POST' && request.url.startsWith('/api/workspaces/')) {
      response.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(archive.length) });
      response.end(archive);
      return;
    }
    json(response, 200, {
      workspace_root: '/home/dev/app', mode: 'create', files: 3, deleted: 0, branch: 'main', head: null,
      backups: [], warnings: [],
    });
  }, async (url, received) => {
    const exported = await exportHandoffFiles(url, 'ws 1', { mode: 'create', include_ignored: true });
    assert.equal(exported.headers.get('content-length'), String(archive.length));
    assert.ok(exported.body);
    const result = await importHandoffFiles(url, { mode: 'create' }, exported.body);

    assert.equal(result.files, 3);
    assert.equal(received[0]?.url, '/api/workspaces/ws%201/handoff/files');
    assert.deepEqual(JSON.parse(received[0]!.body.toString()), { mode: 'create', include_ignored: true });
    assert.equal(received[1]?.url, '/api/handoff/files?mode=create');
    assert.equal(received[1]?.contentType, 'application/gzip');
    assert.ok(received[1]!.body.equals(archive));
  });
});

test('runtime refusals surface their message', async () => {
  await withServer((_request, response) => {
    json(response, 409, { detail: { code: 'handoff_chat_busy', message: 'Wait for the current reply to finish' } });
  }, async (url) => {
    await assert.rejects(
      importChatHandoff(url, 'ws_1', new Uint8Array([1, 2, 3]), { sourceSpace: 'This Mac' }),
      (error: unknown) => error instanceof RuntimeError && error.status === 409
        && /Wait for the current reply/.test(error.message),
    );
  });
});

test('the source describes the project and the target plans where it goes', async () => {
  const project = { project_id: 'hp_0123456789abcdef', name: 'app', path: '/Users/me/app', hostname: 'mac', git: null };
  await withServer((request, response) => {
    if (request.url.endsWith('/handoff/project')) {
      json(response, 200, project);
      return;
    }
    json(response, 200, { project_id: project.project_id, path: '/home/dev/.cairnly/handoff-projects/hp_0123456789abcdef/app', mode: 'create', origin: false, hostname: 'devbox', known_commits: [] });
  }, async (url, received) => {
    const described = await describeHandoffProject(url, 'ws 1');
    assert.equal(described.project_id, project.project_id);
    assert.equal(received[0]?.url, '/api/workspaces/ws%201/handoff/project');

    const plan = await planHandoffDestination(url, described);
    assert.equal(plan.mode, 'create');
    assert.equal(received[1]?.url, '/api/handoff/plan');
    assert.deepEqual(JSON.parse(received[1]!.body.toString()), { project_id: project.project_id, name: 'app', root_commits: null });

    await planHandoffDestination(url, { ...described, git: { branch: 'main', head: null, dirty: false, root_commits: ['a'.repeat(40)] } });
    assert.deepEqual(JSON.parse(received[2]!.body.toString()).root_commits, ['a'.repeat(40)]);
  });
});

test('chat import returns a normalized summary', async () => {
  await withServer((_request, response) => {
    json(response, 200, { chat: { chat_id: 'chat_1', title: 'Moved' }, warnings: ['Skipped x'] });
  }, async (url, received) => {
    const imported = await importChatHandoff(url, 'ws_1', new Uint8Array([7]), { sourceSpace: 'This Mac' });
    assert.equal(imported.chat.chat_id, 'chat_1');
    assert.equal(imported.chat.title, 'Moved');
    assert.deepEqual(imported.warnings, ['Skipped x']);
    assert.equal(received[0]?.url, '/api/workspaces/ws_1/chats/handoff?source_space=This+Mac');
    assert.deepEqual([...received[0]!.body], [7]);
  });
});
