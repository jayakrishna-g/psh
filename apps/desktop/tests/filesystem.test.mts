import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import type { Readable } from 'node:stream';

import {
  FsIsDirectoryError,
  FsNotFoundError,
  FsOutsideRootError,
  FsRangeNotSatisfiableError,
} from '../src/main/services/filesystem/errors.ts';
import {
  buildWorkspaceIndexCacheKey,
  WorkspaceFileIndexCache,
} from '../src/main/services/filesystem/index-cache.ts';
import { LocalFileSystemProvider } from '../src/main/services/filesystem/local.ts';
import { sshCommands } from '../src/main/ssh/sessions.ts';
import {
  buildOpenSshJsonCommand,
  OpenSshFileSystemProvider,
  quotePosix,
} from '../src/main/services/filesystem/openssh.ts';
import {
  isInsideOrEqual,
  resolveWithinRoot,
} from '../src/main/services/filesystem/path-utils.ts';
import { classifyPreviewBuffer } from '../src/main/services/filesystem/preview.ts';
import {
  MAX_WORKSPACE_FILE_WRITE_BYTES,
  workspaceFileRevision,
} from '../src/main/services/filesystem/revision.ts';

const WS = { kind: 'workspace', workspaceId: 'ws_000000000000' } as const;
const execFileAsync = promisify(execFile);

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

test('path containment keeps workspace paths inside the root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-fs-root-'));
  try {
    assert.equal(isInsideOrEqual(root, join(root, 'src', 'a.ts')), true);
    assert.equal(isInsideOrEqual(root, join(root, '..', 'outside.ts')), false);
    assert.equal(resolveWithinRoot(root, 'src/a.ts'), join(root, 'src', 'a.ts'));
    assert.throws(() => resolveWithinRoot(root, '../outside.ts'), /outside the workspace root/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('native picker provider lists and previews files while leaving indexing to Runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-fs-provider-'));
  try {
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    await writeFile(join(root, 'blob.bin'), Buffer.from([0, 1, 2, 3]));

    const provider = new LocalFileSystemProvider(root);
    const listed = await provider.listChildren({
      scope: { kind: 'workspace', workspaceId: 'ws_000000000000' },
      path: '',
    });
    assert.deepEqual(listed.entries.map((entry) => [entry.name, entry.kind]), [
      ['src', 'directory'],
      ['blob.bin', 'file'],
    ]);

    await assert.rejects(provider.indexWorkspace({ workspaceId: 'ws_000000000000' }), /owned by Runtime/);

    const preview = await provider.previewFile({
      scope: { kind: 'workspace', workspaceId: 'ws_000000000000' },
      path: 'src/a.ts',
    });
    assert.equal(preview.kind, 'text');
    assert.match(preview.content ?? '', /export const a/);
    assert.equal(preview.revision, workspaceFileRevision('export const a = 1;\n'));

    const binary = await provider.previewFile({
      scope: { kind: 'workspace', workspaceId: 'ws_000000000000' },
      path: 'blob.bin',
    });
    assert.equal(binary.kind, 'binary');

    const created = await provider.createFolder({
      scope: { kind: 'workspace', workspaceId: 'ws_000000000000' },
      parentPath: '',
      name: 'notes',
    });
    assert.equal(created.entry.kind, 'directory');
    assert.equal(created.entry.path, 'notes');

    const relisted = await provider.listChildren({
      scope: { kind: 'workspace', workspaceId: 'ws_000000000000' },
      path: '',
    });
    assert(relisted.entries.some((entry) => entry.name === 'notes' && entry.kind === 'directory'));

    await assert.rejects(
      () => provider.createFolder({
        scope: { kind: 'workspace', workspaceId: 'ws_000000000000' },
        parentPath: '',
        name: '../outside',
      }),
      /path separators/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspace directory listing includes hidden and git-ignored entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-fs-ignored-tree-'));
  try {
    await execFileAsync('git', ['init', '--quiet', root]);
    await writeFile(join(root, '.gitignore'), 'generated/\n');
    await mkdir(join(root, 'generated'));
    await writeFile(join(root, 'generated', 'artifact.js'), 'generated\n');

    const provider = new LocalFileSystemProvider(root);
    const rootListing = await provider.listChildren({
      scope: WS,
      path: '',
      includeHidden: true,
    });
    assert(rootListing.entries.some((entry) => entry.path === '.gitignore'));
    assert(rootListing.entries.some((entry) => entry.path === 'generated' && entry.kind === 'directory'));

    const ignoredDirectory = await provider.listChildren({
      scope: WS,
      path: 'generated',
      includeHidden: true,
    });
    assert(ignoredDirectory.entries.some((entry) => entry.path === 'generated/artifact.js'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('local provider writes atomically and refuses a stale revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-fs-write-'));
  try {
    const filePath = join(root, 'notes.txt');
    await writeFile(filePath, 'before\n');
    const provider = new LocalFileSystemProvider(root);
    const preview = await provider.previewFile({ scope: WS, path: 'notes.txt' });
    assert.equal(preview.kind, 'text');
    assert(preview.revision);

    const saved = await provider.writeFile({
      scope: WS,
      path: 'notes.txt',
      content: 'after\n',
      expectedRevision: preview.revision,
    });
    assert.equal(saved.status, 'saved');
    assert.equal(await readFile(filePath, 'utf-8'), 'after\n');
    if (saved.status !== 'saved') return;
    assert.equal(saved.revision, workspaceFileRevision('after\n'));

    await writeFile(filePath, 'external change\n');
    const conflict = await provider.writeFile({
      scope: WS,
      path: 'notes.txt',
      content: 'must not win\n',
      expectedRevision: saved.revision,
    });
    assert.deepEqual(conflict, {
      status: 'conflict',
      path: 'notes.txt',
      currentRevision: workspaceFileRevision('external change\n'),
    });
    assert.equal(await readFile(filePath, 'utf-8'), 'external change\n');

    await assert.rejects(
      () => provider.writeFile({
        scope: WS,
        path: 'notes.txt',
        content: 'x'.repeat(MAX_WORKSPACE_FILE_WRITE_BYTES + 1),
        expectedRevision: workspaceFileRevision('external change\n'),
      }),
      /cannot exceed 5 MB/,
    );
    assert.equal(await readFile(filePath, 'utf-8'), 'external change\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('local provider preserves arbitrary binary bytes and revision conflicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-fs-binary-write-'));
  try {
    const filePath = join(root, 'book.xlsx');
    const original = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff, 0x80]);
    const next = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0xfe, 0xff]);
    await writeFile(filePath, original);
    const provider = new LocalFileSystemProvider(root);

    const saved = await provider.writeFile({
      scope: WS,
      path: 'book.xlsx',
      bytes: next,
      expectedRevision: workspaceFileRevision(original),
    });
    assert.equal(saved.status, 'saved');
    assert.deepEqual(await readFile(filePath), Buffer.from(next));
    if (saved.status !== 'saved') return;

    await writeFile(filePath, original);
    const conflict = await provider.writeFile({
      scope: WS,
      path: 'book.xlsx',
      bytes: next,
      expectedRevision: saved.revision,
    });
    assert.equal(conflict.status, 'conflict');
    assert.deepEqual(await readFile(filePath), original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('local provider refuses to write through a symlink outside the workspace', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cairnly-fs-write-sym-'));
  try {
    const root = join(base, 'root');
    const outside = join(base, 'outside.txt');
    await mkdir(root);
    await writeFile(outside, 'outside\n');
    await symlink(outside, join(root, 'link.txt'));
    const provider = new LocalFileSystemProvider(root);

    await assert.rejects(
      () => provider.writeFile({
        scope: WS,
        path: 'link.txt',
        content: 'blocked\n',
        expectedRevision: workspaceFileRevision('outside\n'),
      }),
      FsOutsideRootError,
    );
    assert.equal(await readFile(outside, 'utf-8'), 'outside\n');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('previewFile classifies media by extension (image not "large") and tags markdown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-fs-media-'));
  try {
    // A "png" larger than the 256 KB text cap — must still be 'image', not 'large'.
    await writeFile(join(root, 'big.png'), Buffer.alloc(300 * 1024, 1));
    await writeFile(join(root, 'readme.md'), '# Title\n\nbody\n');
    await writeFile(join(root, 'data.csv'), 'name,score\nAda,42\n');
    await writeFile(join(root, 'book.xlsx'), Buffer.alloc(300 * 1024, 1));
    const provider = new LocalFileSystemProvider(root);

    const img = await provider.previewFile({ scope: WS, path: 'big.png' });
    assert.equal(img.kind, 'image');
    assert.equal(img.mime, 'image/png');
    assert.equal(img.content, undefined); // bytes come via the protocol, not inline

    const md = await provider.previewFile({ scope: WS, path: 'readme.md' });
    assert.equal(md.kind, 'markdown');
    assert.equal(md.mime, 'text/markdown');
    assert.match(md.content ?? '', /# Title/);

    const csv = await provider.previewFile({ scope: WS, path: 'data.csv' });
    assert.equal(csv.kind, 'spreadsheet');
    assert.equal(csv.mime, 'text/csv');
    assert.equal(csv.content, undefined);

    const workbook = await provider.previewFile({ scope: WS, path: 'book.xlsx' });
    assert.equal(workbook.kind, 'spreadsheet');
    assert.equal(workbook.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.equal(workbook.content, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('openReadStream streams bytes, honors ranges, and reuses the sandbox guard', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-fs-read-'));
  try {
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'data.txt'), 'hello world');
    const provider = new LocalFileSystemProvider(root);

    const full = await provider.openReadStream({ scope: WS, path: 'data.txt' });
    assert.equal(full.size, 11);
    assert.equal(full.acceptRanges, true);
    assert.equal(full.rangeApplied, false);
    assert.equal((await readAll(full.stream)).toString('utf-8'), 'hello world');

    const ranged = await provider.openReadStream({ scope: WS, path: 'data.txt' }, { start: 6, end: 10 });
    assert.equal(ranged.rangeApplied, true);
    assert.equal(ranged.start, 6);
    assert.equal(ranged.end, 10);
    assert.equal((await readAll(ranged.stream)).toString('utf-8'), 'world');

    const suffix = await provider.openReadStream({ scope: WS, path: 'data.txt' }, { suffix: 5 });
    assert.equal((await readAll(suffix.stream)).toString('utf-8'), 'world');

    await assert.rejects(
      () => provider.openReadStream({ scope: WS, path: '../outside.txt' }),
      FsOutsideRootError,
    );
    await assert.rejects(
      () => provider.openReadStream({ scope: WS, path: 'nope.txt' }),
      FsNotFoundError,
    );
    await assert.rejects(
      () => provider.openReadStream({ scope: WS, path: 'src' }),
      FsIsDirectoryError,
    );
    await assert.rejects(
      () => provider.openReadStream({ scope: WS, path: 'data.txt' }, { start: 100 }),
      FsRangeNotSatisfiableError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('openReadStream rejects an in-root symlink that escapes the workspace root', async () => {
  const base = await mkdtemp(join(tmpdir(), 'cairnly-fs-sym-'));
  try {
    const root = join(base, 'root');
    await mkdir(root);
    await writeFile(join(base, 'secret.txt'), 'TOP SECRET');
    // A symlink living inside the root but pointing outside it.
    await symlink(join(base, 'secret.txt'), join(root, 'link.txt'));
    const provider = new LocalFileSystemProvider(root);
    await assert.rejects(
      () => provider.openReadStream({ scope: WS, path: 'link.txt' }),
      FsOutsideRootError,
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('openReadStream refuses a rootless (local-picker) provider', async () => {
  const provider = new LocalFileSystemProvider(null);
  await assert.rejects(
    () => provider.openReadStream({ scope: { kind: 'local-picker' }, path: '/etc/hosts' }),
    FsOutsideRootError,
  );
});

test('preview guard classifies large and binary buffers without renderer logic', () => {
  assert.equal(
    classifyPreviewBuffer({
      path: 'big.txt',
      buffer: Buffer.from('abc'),
      sizeBytes: 10,
      maxBytes: 3,
    }).kind,
    'large',
  );
  assert.equal(
    classifyPreviewBuffer({
      path: 'image.bin',
      buffer: Buffer.from([0, 1, 2]),
      sizeBytes: 3,
    }).kind,
    'binary',
  );
});

test('OpenSSH command builder quotes scripts and arguments as a single JSON command', () => {
  assert.equal(quotePosix("a'b"), "'a'\\''b'");
  const command = buildOpenSshJsonCommand('print("ok")', ["~/a b", "x'y"]);
  assert.ok(command.startsWith('"${CAIRNLY_SSH_SESSION_PYTHON:-python3}" -c '));
  assert.match(command, /'~\/a b'/);
  assert.match(command, /'x'\\''y'/);
});

test('OpenSSH command builder preserves adversarial paths as argv without execution', () => {
  const args = [
    "quote'path",
    'back\\slash',
    'line one\nline two',
    '$(printf injected)',
    '; touch should-not-run',
  ];
  const command = buildOpenSshJsonCommand(
    'import json, sys; print(json.dumps(sys.argv[1:]))',
    args,
  );
  const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

test('OpenSSH picker never runs a native Git index command', async (t) => {
  const provider = new OpenSshFileSystemProvider({ host: 'unused', user: 'unused' }, '/unused');
  const execute = t.mock.method(provider as any, 'runJsonCommand', async () => { throw new Error('unexpected SSH execution'); });
  await assert.rejects(provider.indexWorkspace({ workspaceId: 'ws_test' }), /owned by Runtime/);
  assert.equal(execute.mock.callCount(), 0);
});

test('OpenSSH commands use the session interpreter without requiring python3 on PATH', { skip: process.platform === 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-picker-python-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const detected = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  assert.equal(detected.status, 0, detected.stderr);
  const python = join(root, "managed ' python");
  await symlink(detected.stdout.trim(), python);
  const args = ["folder with ' quotes", '$(must-not-run)'];
  const command = buildOpenSshJsonCommand('import json,sys; print(json.dumps(sys.argv[1:]))', args);
  const result = spawnSync('/bin/sh', ['-c', command], {
    encoding: 'utf8', env: { PATH: root, CAIRNLY_SSH_SESSION_PYTHON: python },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

test('OpenSSH provider previews, writes, and detects conflicts through stdin', {
  skip: process.platform === 'win32',
}, async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'cairnly-fs-ssh-write-'));
  const root = join(base, 'workspace');
  t.mock.method(sshCommands, 'run', async (_identity, command, options = {}) => {
    const result = spawnSync('/bin/sh', ['-c', command], {
      input: options.input as Buffer | string | undefined, encoding: 'utf8',
    });
    return { ok: result.status === 0, stdout: result.stdout.trim(), stderr: result.stderr.trim(), exitCode: result.status ?? 1 };
  });
  try {
    await mkdir(root);
    await writeFile(join(root, 'remote.txt'), 'before\n');
    const originalBinary = Buffer.from([0x50, 0x4b, 0x00, 0xff, 0x80]);
    const nextBinary = Uint8Array.from([0x50, 0x4b, 0x01, 0xfe, 0x81]);
    await writeFile(join(root, 'remote.xlsx'), originalBinary);
    const provider = new OpenSshFileSystemProvider(
      { host: 'fake', user: 'test' },
      root,
    );
    const preview = await provider.previewFile({ scope: WS, path: 'remote.txt' });
    assert.equal(preview.kind, 'text');
    assert.equal(preview.revision, workspaceFileRevision('before\n'));

    const saved = await provider.writeFile({
      scope: WS,
      path: 'remote.txt',
      content: 'after over ssh\n',
      expectedRevision: preview.revision ?? '',
    });
    assert.equal(saved.status, 'saved');
    assert.equal(await readFile(join(root, 'remote.txt'), 'utf-8'), 'after over ssh\n');
    if (saved.status !== 'saved') return;

    const binarySaved = await provider.writeFile({
      scope: WS,
      path: 'remote.xlsx',
      bytes: nextBinary,
      expectedRevision: workspaceFileRevision(originalBinary),
    });
    assert.equal(binarySaved.status, 'saved');
    assert.deepEqual(await readFile(join(root, 'remote.xlsx')), Buffer.from(nextBinary));

    await writeFile(join(root, 'remote.txt'), 'external remote change\n');
    const conflict = await provider.writeFile({
      scope: WS,
      path: 'remote.txt',
      content: 'must not win\n',
      expectedRevision: saved.revision,
    });
    assert.deepEqual(conflict, {
      status: 'conflict',
      path: 'remote.txt',
      currentRevision: workspaceFileRevision('external remote change\n'),
    });
    assert.equal(await readFile(join(root, 'remote.txt'), 'utf-8'), 'external remote change\n');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('workspace index cache key is stable and option-sensitive', () => {
  assert.equal(
    buildWorkspaceIndexCacheKey({ workspaceId: 'ws_000000000000', includeHidden: false, limit: 10 }),
    buildWorkspaceIndexCacheKey({ workspaceId: 'ws_000000000000', includeHidden: false, limit: 10 }),
  );
  assert.notEqual(
    buildWorkspaceIndexCacheKey({ workspaceId: 'ws_000000000000', includeHidden: false, limit: 10 }),
    buildWorkspaceIndexCacheKey({ workspaceId: 'ws_000000000000', includeHidden: true, limit: 10 }),
  );
});

test('workspace index cache coalesces concurrent remote-style loads', async () => {
  const cache = new WorkspaceFileIndexCache();
  const request = { workspaceId: 'ws_remote', includeHidden: false, limit: 10 };
  const result = {
    workspaceId: 'ws_remote',
    root: '/remote/repo',
    paths: ['src/app.ts'],
    source: 'git' as const,
    truncated: false,
  };
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const load = async () => {
    calls += 1;
    await gate;
    return result;
  };

  const first = cache.getOrLoad(request, load);
  const second = cache.getOrLoad(request, load);
  assert.equal(calls, 1);
  release();

  assert.deepEqual(await Promise.all([first, second]), [result, result]);
  assert.equal(calls, 1);
});

test('workspace index cache starts its TTL after a slow load completes', async () => {
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  try {
    const cache = new WorkspaceFileIndexCache(100);
    const request = { workspaceId: 'ws_remote' };
    const result = {
      workspaceId: 'ws_remote',
      root: '/remote/repo',
      paths: ['README.md'],
      source: 'git' as const,
      truncated: false,
    };
    let calls = 0;
    const first = cache.getOrLoad(request, async () => {
      calls += 1;
      now += 1_000;
      return result;
    });
    await first;
    now += 99;
    await cache.getOrLoad(request, async () => {
      calls += 1;
      return result;
    });

    assert.equal(calls, 1);
  } finally {
    Date.now = originalNow;
  }
});

test('workspace index invalidation prevents an older in-flight load from repopulating cache', async () => {
  const cache = new WorkspaceFileIndexCache();
  const request = { workspaceId: 'ws_remote' };
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const stale = cache.getOrLoad(request, async () => {
    calls += 1;
    await gate;
    return {
      workspaceId: 'ws_remote', root: '/old', paths: [], source: 'git', truncated: false,
    };
  });

  cache.invalidate('ws_remote');
  release();
  await stale;
  const fresh = await cache.getOrLoad(request, async () => {
    calls += 1;
    return {
      workspaceId: 'ws_remote', root: '/new', paths: [], source: 'git', truncated: false,
    };
  });

  assert.equal(calls, 2);
  assert.equal(fresh.root, '/new');
});
