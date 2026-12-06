import { execFile } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { QueryClient } from '@tanstack/react-query';

import { HostRelayManager } from '../src/main/ssh/host-relay.ts';
import { workspaceChatCachePolicy } from '../src/renderer/src/lib/workspace-chat-cache.ts';
import { configureRuntimeClientIdentity } from '../../../packages/runtime-bindings/src/core/client-identity.ts';
import { ChatSocket } from '../../../packages/runtime-bindings/src/streaming-core/socket.ts';

const execFileAsync = promisify(execFile);

type CliOptions = {
  target: string | null;
  identityFile: string | null;
  port: number;
  remoteRuntimeLauncher: string | null;
  remoteRuntimeUserId: string | null;
  remoteRuntimeWorkspace: string | null;
  localWorkspace: string;
  runtimeUrl: string | null;
  runtimeWorkspace: string | null;
  samples: number;
  endpointSamples: number;
  compression: boolean;
  bulk: boolean;
  contention: boolean;
};

type TimedResult = {
  elapsedMs: number;
  stdoutBytes: number;
};

type Summary = {
  samples: number;
  minMs: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
};

function parseArgs(argv: string[]): CliOptions {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    values.set(arg.slice(2), value);
    index += 1;
  }

  const port = Number(values.get('port') ?? 22);
  const samples = Number(values.get('samples') ?? 7);
  const endpointSamples = Number(values.get('endpoint-samples') ?? Math.max(samples, 20));
  const compression = values.get('compression') ?? 'yes';
  const bulk = values.get('bulk') ?? 'yes';
  const contention = values.get('contention') ?? 'no';
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid --port: ${values.get('port')}`);
  }
  if (!Number.isSafeInteger(samples) || samples < 3 || samples > 100) {
    throw new Error('--samples must be an integer from 3 to 100');
  }
  if (!Number.isSafeInteger(endpointSamples) || endpointSamples < 3 || endpointSamples > 100) {
    throw new Error('--endpoint-samples must be an integer from 3 to 100');
  }
  if (!['yes', 'no'].includes(compression)) {
    throw new Error('--compression must be yes or no');
  }
  if (!['yes', 'no'].includes(bulk)) {
    throw new Error('--bulk must be yes or no');
  }
  if (!['yes', 'no'].includes(contention)) {
    throw new Error('--contention must be yes or no');
  }

  return {
    target: values.get('target') ?? null,
    identityFile: values.get('identity')?.replace(/^~/, os.homedir()) ?? null,
    port,
    remoteRuntimeLauncher: values.get('remote-runtime-launcher') ?? null,
    remoteRuntimeUserId: values.get('remote-runtime-user-id') ?? null,
    remoteRuntimeWorkspace: values.get('remote-runtime-workspace') ?? null,
    localWorkspace: values.get('local-workspace') ?? process.cwd(),
    runtimeUrl: values.get('runtime-url') ?? null,
    runtimeWorkspace: values.get('runtime-workspace') ?? null,
    samples,
    endpointSamples,
    compression: compression === 'yes',
    bulk: bulk === 'yes',
    contention: contention === 'yes',
  };
}

function quantile(sorted: number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
}

function summarize(values: number[]): Summary {
  const sorted = [...values].sort((left, right) => left - right);
  return {
    samples: sorted.length,
    minMs: Number(sorted[0].toFixed(1)),
    medianMs: Number(quantile(sorted, 0.5).toFixed(1)),
    p95Ms: Number(quantile(sorted, 0.95).toFixed(1)),
    maxMs: Number(sorted.at(-1)!.toFixed(1)),
  };
}

async function timed(command: string, args: string[], options: {
  timeoutMs?: number;
  maxBuffer?: number;
} = {}): Promise<TimedResult> {
  const started = performance.now();
  const result = await execFileAsync(command, args, {
    encoding: 'buffer',
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
  });
  return {
    elapsedMs: performance.now() - started,
    stdoutBytes: result.stdout.byteLength,
  };
}

async function sample(run: () => Promise<TimedResult>, count: number): Promise<{
  summary: Summary;
  stdoutBytes: number;
}> {
  const results: TimedResult[] = [];
  for (let index = 0; index < count; index += 1) results.push(await run());
  return {
    summary: summarize(results.map((result) => result.elapsedMs)),
    stdoutBytes: Math.max(...results.map((result) => result.stdoutBytes)),
  };
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not resolve benchmark port');
  return address.port;
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function benchmarkRelay(samples: number): Promise<Record<string, unknown>> {
  const payload = JSON.stringify({ ok: true, data: 'x'.repeat(4_096) });
  const upstream = http.createServer((_request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(payload);
  });
  const upstreamPort = await listen(upstream);
  const relay = new HostRelayManager();
  const endpoint = await relay.ensure('benchmark');
  relay.setUpstream('benchmark', upstreamPort);
  const directUrl = `http://127.0.0.1:${upstreamPort}/health`;
  const relayUrl = `${endpoint.runtimeUrl}/health`;

  const request = async (url: string): Promise<TimedResult> => {
    const started = performance.now();
    const response = await fetch(url);
    const body = await response.arrayBuffer();
    if (!response.ok) throw new Error(`HTTP benchmark failed: ${response.status}`);
    return { elapsedMs: performance.now() - started, stdoutBytes: body.byteLength };
  };

  try {
    await request(directUrl);
    await request(relayUrl);
    const direct = await sample(() => request(directUrl), Math.max(samples, 20));
    const relayed = await sample(() => request(relayUrl), Math.max(samples, 20));
    return {
      direct,
      relayed,
      medianOverheadMs: Number(
        (relayed.summary.medianMs - direct.summary.medianMs).toFixed(1),
      ),
    };
  } finally {
    await relay.release('benchmark');
    await close(upstream);
  }
}

async function benchmarkRuntime(
  options: CliOptions,
): Promise<Record<string, unknown> | null> {
  if (!options.runtimeUrl) return null;

  const runtimeUrl = new URL(options.runtimeUrl);
  if (
    runtimeUrl.protocol !== 'http:'
    || !['127.0.0.1', 'localhost'].includes(runtimeUrl.hostname)
    || !runtimeUrl.port
  ) {
    throw new Error('--runtime-url must be an http://127.0.0.1:<port> URL');
  }

  const relay = new HostRelayManager();
  const endpoint = await relay.ensure('runtime-benchmark');
  relay.setUpstream('runtime-benchmark', Number(runtimeUrl.port));
  const chatId = options.runtimeWorkspace
    ? await firstChatId(runtimeUrl.href, options.runtimeWorkspace)
    : null;
  const paths = [
    '/health',
    '/ready',
    '/api/workspaces',
    ...(options.runtimeWorkspace
      ? [
          `/api/workspaces/${encodeURIComponent(options.runtimeWorkspace)}/chats?limit=30`,
          `/api/workspaces/${encodeURIComponent(options.runtimeWorkspace)}/chats/pinned`,
          ...(chatId
            ? [`/api/workspaces/${encodeURIComponent(options.runtimeWorkspace)}/chats/${encodeURIComponent(chatId)}`]
            : []),
        ]
      : []),
  ];

  try {
    return {
      endpoints: await benchmarkRuntimeEndpoints({
        directUrl: runtimeUrl.href,
        relayedUrl: endpoint.runtimeUrl,
        paths,
        samples: options.endpointSamples,
      }),
      workspaceChatCache: options.runtimeWorkspace
        ? await benchmarkWorkspaceChatCache({
            runtimeUrl: runtimeUrl.href,
            workspaceId: options.runtimeWorkspace,
            samples: options.samples,
            isRemote: false,
          })
        : null,
      socket: await benchmarkSocket(runtimeUrl.href, chatId, options.samples),
    };
  } finally {
    await relay.release('runtime-benchmark');
  }
}

async function firstChatId(
  runtimeUrl: string,
  workspaceId: string,
  authToken?: string,
): Promise<string | null> {
  const path = `/api/workspaces/${encodeURIComponent(workspaceId)}/chats?limit=1`;
  const response = await fetch(new URL(path, runtimeUrl), {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  });
  if (!response.ok) return null;
  const chats = await response.json() as Array<{ chat_id?: unknown }>;
  const chatId = chats[0]?.chat_id;
  return typeof chatId === 'string' && chatId.length > 0 ? chatId : null;
}

async function firstAvailableChat(
  runtimeUrl: string,
  authToken?: string,
): Promise<{ workspaceId: string; chatId: string } | null> {
  const response = await fetch(new URL('/api/workspaces', runtimeUrl), {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  });
  if (!response.ok) return null;
  const workspaces = await response.json() as Array<{ workspace_id?: unknown }>;
  for (const workspace of workspaces) {
    if (typeof workspace.workspace_id !== 'string' || !workspace.workspace_id) continue;
    const chatId = await firstChatId(runtimeUrl, workspace.workspace_id, authToken);
    if (chatId) return { workspaceId: workspace.workspace_id, chatId };
  }
  return null;
}

async function benchmarkSocket(
  runtimeUrl: string,
  chatId: string | null,
  samples: number,
  authToken?: string,
): Promise<Record<string, unknown>> {
  const healthResponse = await fetch(new URL('/health', runtimeUrl), {
    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
  });
  const health = await healthResponse.json() as { variant?: unknown; version?: unknown };
  if (typeof health.variant === 'string' && typeof health.version === 'string') {
    configureRuntimeClientIdentity({
      name: 'desktop',
      variant: health.variant,
      version: health.version,
    });
  }
  const connect: TimedResult[] = [];
  const join: TimedResult[] = [];
  for (let index = 0; index < samples; index += 1) {
    const socket = new ChatSocket({
      url: runtimeUrl,
      auth: authToken ? { token: authToken } : undefined,
    });
    try {
      const connectStarted = performance.now();
      await socket.waitUntilConnected(15_000);
      connect.push({ elapsedMs: performance.now() - connectStarted, stdoutBytes: 0 });
      if (chatId) {
        const joinStarted = performance.now();
        await socket.joinChat(chatId);
        join.push({ elapsedMs: performance.now() - joinStarted, stdoutBytes: 0 });
      }
    } finally {
      socket.close();
    }
  }
  return {
    connect: {
      summary: summarize(connect.map((result) => result.elapsedMs)),
    },
    ...(join.length > 0
      ? { join: { summary: summarize(join.map((result) => result.elapsedMs)) } }
      : {}),
  };
}

async function benchmarkRuntimeEndpoints(options: {
  directUrl: string;
  relayedUrl: string;
  paths: string[];
  samples: number;
  authToken?: string;
}): Promise<Record<string, unknown>> {
  const request = async (baseUrl: string, path: string): Promise<TimedResult> => {
    const started = performance.now();
    const response = await fetch(new URL(path, baseUrl), {
      headers: options.authToken
        ? { Authorization: `Bearer ${options.authToken}` }
        : undefined,
    });
    const body = await response.arrayBuffer();
    if (!response.ok) {
      throw new Error(`Runtime benchmark failed for ${path}: ${response.status}`);
    }
    return { elapsedMs: performance.now() - started, stdoutBytes: body.byteLength };
  };

  const measurements: Record<string, unknown> = {};
  for (const path of options.paths) {
    try {
      await request(options.directUrl, path);
      await request(options.relayedUrl, path);
      const direct = await sample(
        () => request(options.directUrl, path),
        options.samples,
      );
      const relayed = await sample(
        () => request(options.relayedUrl, path),
        options.samples,
      );
      measurements[path] = {
        direct,
        relayed,
        medianOverheadMs: Number(
          (relayed.summary.medianMs - direct.summary.medianMs).toFixed(1),
        ),
      };
    } catch (error) {
      measurements[path] = {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return measurements;
}

async function timedRuntimeRequest(
  runtimeUrl: string,
  path: string,
  authToken: string,
  timeoutMs: number,
): Promise<TimedResult> {
  const started = performance.now();
  const response = await fetch(new URL(path, runtimeUrl), {
    headers: { Authorization: `Bearer ${authToken}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.arrayBuffer();
  if (!response.ok) throw new Error(`Runtime benchmark request failed: ${response.status}`);
  return { elapsedMs: performance.now() - started, stdoutBytes: body.byteLength };
}

async function benchmarkRemoteContention(options: {
  runtimeUrl: string;
  workspaceId: string;
  authToken: string;
}): Promise<Record<string, unknown>> {
  const workspace = encodeURIComponent(options.workspaceId);
  const request = async (): Promise<TimedResult> => {
    const started = performance.now();
    const response = await fetch(
      new URL(`/api/workspaces/${workspace}/chats?limit=30`, options.runtimeUrl),
      { headers: { Authorization: `Bearer ${options.authToken}` } },
    );
    const body = await response.arrayBuffer();
    if (!response.ok) throw new Error(`Contention chat-list request failed: ${response.status}`);
    return { elapsedMs: performance.now() - started, stdoutBytes: body.byteLength };
  };
  const run = async (
    path: string,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> => {
    const idle = await sample(request, 5);
    let operationFinished = false;
    const operationStarted = performance.now();
    const operation = timedRuntimeRequest(options.runtimeUrl, path, options.authToken, timeoutMs).finally(() => {
      operationFinished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    let requestsWhileActive = 0;
    const contendedResults: TimedResult[] = [];
    for (let index = 0; index < 5; index += 1) {
      if (!operationFinished) requestsWhileActive += 1;
      contendedResults.push(await request());
    }
    const operationResult = await operation;
    const contended = summarize(contendedResults.map((result) => result.elapsedMs));
    const idleMedian = idle.summary.medianMs;
    return {
      operationMs: Number((performance.now() - operationStarted).toFixed(1)),
      operationStdoutBytes: operationResult.stdoutBytes,
      requestsWhileActive,
      idle: idle.summary,
      contended,
      medianSlowdownMs: Number((contended.medianMs - idleMedian).toFixed(1)),
      medianSlowdownPercent: idleMedian > 0
        ? Number((((contended.medianMs / idleMedian) - 1) * 100).toFixed(1))
        : null,
    };
  };

  return {
    gitStatus: await run(`/api/workspaces/${workspace}/git/status`, 45_000),
    fileIndex: await run(
      `/api/workspaces/${workspace}/filesystem/index?includeHidden=false&limit=25000`,
      75_000,
    ),
  };
}

async function benchmarkWorkspaceChatCache(options: {
  runtimeUrl: string;
  workspaceId: string;
  samples: number;
  isRemote: boolean;
  authToken?: string;
}): Promise<Record<string, unknown>> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const policy = workspaceChatCachePolicy(options.isRemote);
  let networkRequests = 0;
  const request = async (path: string): Promise<number> => {
    networkRequests += 1;
    const response = await fetch(new URL(path, options.runtimeUrl), {
      headers: options.authToken
        ? { Authorization: `Bearer ${options.authToken}` }
        : undefined,
    });
    const body = await response.arrayBuffer();
    if (!response.ok) {
      throw new Error(`Workspace chat cache benchmark failed for ${path}: ${response.status}`);
    }
    return body.byteLength;
  };
  const queryKey = ['benchmark', 'workspaceChats', options.runtimeUrl, options.workspaceId];
  const queryFn = async (): Promise<{ stdoutBytes: number }> => {
    const workspace = encodeURIComponent(options.workspaceId);
    const sizes = await Promise.all([
      request(`/api/workspaces/${workspace}/chats/pinned`),
      request(`/api/workspaces/${workspace}/chats?limit=30`),
    ]);
    return { stdoutBytes: sizes.reduce((sum, size) => sum + size, 0) };
  };
  const run = async (): Promise<TimedResult> => {
    const started = performance.now();
    const result = await queryClient.fetchQuery({ queryKey, queryFn, ...policy });
    return {
      elapsedMs: performance.now() - started,
      stdoutBytes: result.stdoutBytes,
    };
  };

  try {
    const firstLoad = await run();
    const warmCache = await sample(run, Math.max(options.samples, 20));
    return {
      policy,
      firstLoadMs: Number(firstLoad.elapsedMs.toFixed(1)),
      warmCache,
      networkRequests,
    };
  } finally {
    queryClient.clear();
  }
}

async function benchmarkRemoteRuntime(
  options: CliOptions,
  controlPath: string,
  warmArgs: string[],
): Promise<Record<string, unknown> | null> {
  if (!options.remoteRuntimeLauncher) return null;
  if (!options.remoteRuntimeUserId) {
    throw new Error('--remote-runtime-user-id is required with --remote-runtime-launcher');
  }

  const statusCommand = [
    `'${options.remoteRuntimeLauncher.replace(/'/g, `'\\''`)}'`,
    'status --json --user-id',
    `'${options.remoteRuntimeUserId.replace(/'/g, `'\\''`)}'`,
  ].join(' ');
  const statusStarted = performance.now();
  const statusResult = await execFileAsync('ssh', [...warmArgs, statusCommand], {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  const statusCommandMs = performance.now() - statusStarted;
  const status = JSON.parse(statusResult.stdout.trim()) as {
    healthy?: boolean;
    port?: number;
    token?: string;
  };
  if (!status.healthy || !Number.isSafeInteger(status.port) || !status.token) {
    throw new Error('Remote runtime status did not return a healthy authenticated endpoint');
  }

  const reservation = http.createServer();
  const localPort = await listen(reservation);
  await close(reservation);
  const forward = `${localPort}:127.0.0.1:${status.port}`;
  const controlArgs = [
    '-o', `ControlPath=${controlPath}`,
    '-p', String(options.port),
  ];
  await execFileAsync('ssh', [
    ...controlArgs,
    '-O', 'forward',
    '-L', forward,
    '--', options.target!,
  ], { encoding: 'utf8', timeout: 10_000 });

  const relay = new HostRelayManager();
  const endpoint = await relay.ensure('remote-runtime-benchmark');
  relay.setUpstream('remote-runtime-benchmark', localPort);
  const directUrl = `http://127.0.0.1:${localPort}`;
  let chatId = options.remoteRuntimeWorkspace
    ? await firstChatId(directUrl, options.remoteRuntimeWorkspace, status.token)
    : null;
  let persistedChatId = chatId;
  let socketWorkspaceId = chatId ? options.remoteRuntimeWorkspace : null;
  let socketChatSource = chatId ? 'requested-workspace' : 'discovered-workspace';
  if (!chatId) {
    const fallback = await firstAvailableChat(directUrl, status.token);
    chatId = fallback?.chatId ?? null;
    persistedChatId = chatId;
    socketWorkspaceId = fallback?.workspaceId ?? null;
  }
  if (!chatId) {
    chatId = `benchmark-empty-room-${process.pid}`;
    socketChatSource = 'synthetic-empty-room';
  }
  const paths = [
    '/health',
    '/ready',
    '/api/workspaces',
    ...(options.remoteRuntimeWorkspace
      ? [
          `/api/workspaces/${encodeURIComponent(options.remoteRuntimeWorkspace)}/chats?limit=30`,
          `/api/workspaces/${encodeURIComponent(options.remoteRuntimeWorkspace)}/chats/pinned`,
          ...(persistedChatId
            ? [`/api/workspaces/${encodeURIComponent(options.remoteRuntimeWorkspace)}/chats/${encodeURIComponent(persistedChatId)}`]
            : []),
        ]
      : []),
  ];

  try {
    return {
      statusCommandMs: Number(statusCommandMs.toFixed(1)),
      endpoints: await benchmarkRuntimeEndpoints({
        directUrl,
        relayedUrl: endpoint.runtimeUrl,
        paths,
        samples: options.endpointSamples,
        authToken: status.token,
      }),
      workspaceChatCache: options.remoteRuntimeWorkspace
        ? await benchmarkWorkspaceChatCache({
            runtimeUrl: directUrl,
            workspaceId: options.remoteRuntimeWorkspace,
            samples: options.samples,
            isRemote: true,
            authToken: status.token,
          })
        : null,
      bulk: options.bulk && options.remoteRuntimeWorkspace
        ? {
            gitStatus: await sample(
              () => timedRuntimeRequest(directUrl, `/api/workspaces/${encodeURIComponent(options.remoteRuntimeWorkspace!)}/git/status`, status.token, 45_000),
              Math.min(options.samples, 5),
            ),
            fileIndex: await sample(
              () => timedRuntimeRequest(directUrl, `/api/workspaces/${encodeURIComponent(options.remoteRuntimeWorkspace!)}/filesystem/index?includeHidden=false&limit=25000`, status.token, 75_000),
              Math.min(options.samples, 3),
            ),
          }
        : null,
      contention: options.contention && options.remoteRuntimeWorkspace
        ? await benchmarkRemoteContention({
            runtimeUrl: directUrl,
            workspaceId: options.remoteRuntimeWorkspace,
            authToken: status.token,
          })
        : null,
      socketWorkspaceId,
      socketChatSource,
      socket: await benchmarkSocket(
        endpoint.runtimeUrl,
        chatId,
        options.samples,
        status.token,
      ),
    };
  } finally {
    await relay.release('remote-runtime-benchmark');
    await execFileAsync('ssh', [
      ...controlArgs,
      '-O', 'cancel',
      '-L', forward,
      '--', options.target!,
    ], { encoding: 'utf8', timeout: 5_000 }).catch(() => undefined);
  }
}

function sshBaseArgs(options: CliOptions, controlPath: string | null): string[] {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'ConnectionAttempts=1',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
  ];
  if (options.compression) args.push('-o', 'Compression=yes');
  if (controlPath) {
    args.push(
      '-o', 'ControlMaster=auto',
      '-o', `ControlPath=${controlPath}`,
      '-o', 'ControlPersist=60s',
    );
  } else {
    args.push('-o', 'ControlMaster=no');
  }
  if (options.identityFile) args.push('-i', options.identityFile);
  args.push('-p', String(options.port), '--', options.target!);
  return args;
}

async function benchmarkSsh(options: CliOptions): Promise<Record<string, unknown> | null> {
  if (!options.target) return null;
  const controlPath = `/tmp/cairnly-ssh-benchmark-${process.pid}-%C`;
  const coldArgs = sshBaseArgs(options, null);
  const warmArgs = sshBaseArgs(options, controlPath);
  const runRemote = (args: string[], command: string, timeoutMs = 30_000) =>
    timed('ssh', [...args, command], { timeoutMs, maxBuffer: 16 * 1024 * 1024 });

  try {
    const fullHandshake = await sample(
      () => runRemote(coldArgs, 'true', 12_000),
      Math.min(options.samples, 3),
    );
    const multiplexedCold = await runRemote(warmArgs, 'true', 12_000);
    const multiplexedWarm = await sample(
      () => runRemote(warmArgs, 'true', 12_000),
      options.samples,
    );

    const measurements: Record<string, unknown> = {
      target: options.target,
      compression: options.compression,
      bulk: options.bulk,
      contention: options.contention,
      fullHandshake,
      multiplexedColdMs: Number(multiplexedCold.elapsedMs.toFixed(1)),
      multiplexedWarm,
      warmVsHandshakeReductionPercent: Number((
        (1 - multiplexedWarm.summary.medianMs / fullHandshake.summary.medianMs) * 100
      ).toFixed(1)),
    };

    measurements.remoteRuntime = await benchmarkRemoteRuntime(
      options,
      controlPath,
      warmArgs,
    );

    return measurements;
  } finally {
    await execFileAsync('ssh', [
      '-o', `ControlPath=${controlPath}`,
      '-p', String(options.port),
      '-O', 'exit',
      '--', options.target,
    ], { timeout: 3_000 }).catch(() => undefined);
  }
}

async function benchmarkLocalWorkspace(options: CliOptions): Promise<Record<string, unknown>> {
  const git = await sample(
    () => timed('git', [
      '-C', options.localWorkspace,
      'status', '--short', '-b', '--porcelain=v1', '--untracked-files=all',
    ]),
    options.samples,
  );
  const index = await sample(
    () => timed('git', [
      '-C', options.localWorkspace,
      'ls-files', '-co', '--exclude-standard',
    ]),
    Math.min(options.samples, 5),
  );
  return { workspace: options.localWorkspace, gitStatus: git, fileIndex: index };
}

const options = parseArgs(process.argv.slice(2));
const output = {
  generatedAt: new Date().toISOString(),
  local: await benchmarkLocalWorkspace(options),
  relay: await benchmarkRelay(options.samples),
  runtime: await benchmarkRuntime(options),
  ssh: await benchmarkSsh(options),
};
console.log(JSON.stringify(output, null, 2));
