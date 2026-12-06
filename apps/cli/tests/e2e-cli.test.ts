import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { NOT_LOGGED_IN_MESSAGE } from '../src/auth-guard.js';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws') as { WebSocketServer: any };

const CLI_ENTRY = fileURLToPath(new URL('../src/index.tsx', import.meta.url));
const TSX_LOADER = fileURLToPath(new URL('../../../node_modules/tsx/dist/loader.mjs', import.meta.url));
const RUNTIME_VERSION = '26.522.0';
const WORKSPACE_ID = 'ws_cli_e2e';
const CHAT_ID = 'chat_cli_e2e';
const STREAM_ID = 'stream_cli_e2e';
const NOW = '2026-05-30T00:00:00.000Z';
const LOOPBACK_E2E_DISABLED =
	process.env.CODEX_SANDBOX_NETWORK_DISABLED === '1' &&
	process.env.CAIRNLY_CLI_E2E_ALLOW_NETWORK !== '1';

type RecordedRequest = {
	method: string;
	path: string;
	body: any;
};

type FakeRuntime = {
	url: string;
	port: number;
	requests: RecordedRequest[];
	prompts: any[];
	socketAuths: any[];
	joinedChats: any[];
	approvalResponses: any[];
	elicitationResponses: any[];
	close: () => Promise<void>;
};

type CliResult = {
	status: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
};

function jsonResponse(response: ServerResponse, status: number, payload: unknown): void {
	response.writeHead(status, { 'Content-Type': 'application/json' });
	response.end(JSON.stringify(payload));
}

async function readJsonBody(request: IncomingMessage): Promise<any> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	const raw = Buffer.concat(chunks).toString('utf8');
	if (!raw.trim()) {
		return null;
	}
	return JSON.parse(raw);
}

function chatSummary(options: {
	workspaceRoot: string | null;
	composerPreferences: any;
	clientContext: any;
}): Record<string, unknown> {
	return {
		chat_id: CHAT_ID,
		workspace_id: WORKSPACE_ID,
		workspace_root: options.workspaceRoot,
		title: null,
		status: 'active',
		is_pinned: false,
		metadata: {},
		extra: {},
		model: 'auto',
		composer_preferences: options.composerPreferences,
		client_context: options.clientContext,
		tool_count: 0,
		local_tools: [],
		warnings: [],
		created_at: NOW,
		updated_at: NOW,
	};
}

function messageRecord(role: 'user' | 'assistant', content: string, sequence: number): Record<string, unknown> {
	return {
		message_id: `${role}_${String(sequence)}`,
		chat_id: CHAT_ID,
		role,
		content,
		metadata: {},
		parent_message_id: null,
		sequence,
		variant_count: 1,
		variant_position: null,
		content_parts: [{ type: 'text', text: content }],
		service_name: null,
		model_name: null,
		finish_reason: role === 'assistant' ? 'stop' : null,
		usage: null,
		request_params: null,
		created_at: NOW,
		updated_at: NOW,
	};
}

function decodeSocketEvent(packet: string): { ackId: string | null; event: string; data: any } | null {
	if (!packet.startsWith('42')) {
		return null;
	}

	let cursor = 2;
	let ackId = '';
	while (cursor < packet.length && packet[cursor] >= '0' && packet[cursor] <= '9') {
		ackId += packet[cursor];
		cursor += 1;
	}

	const payload = JSON.parse(packet.slice(cursor)) as [string, any];
	return {
		ackId: ackId || null,
		event: String(payload[0] ?? ''),
		data: payload[1],
	};
}

function ackSocketEvent(socket: any, ackId: string | null, payload: unknown): void {
	if (!ackId) {
		return;
	}
	socket.send(`43${ackId}${JSON.stringify([payload])}`);
}

function emitSocketEvent(socket: any, event: string, payload: unknown): void {
	socket.send(`42${JSON.stringify([event, payload])}`);
}

async function listenOnLoopback(server: ReturnType<typeof createServer>): Promise<number> {
	return await new Promise<number>((resolve, reject) => {
		const onError = (error: Error) => {
			server.off('error', onError);
			reject(error);
		};
		server.once('error', onError);
		try {
			server.listen(0, '127.0.0.1', () => {
				server.off('error', onError);
				const address = server.address();
				if (!address || typeof address === 'string') {
					reject(new Error('Fake runtime did not bind to a TCP port.'));
					return;
				}
				resolve(address.port);
			});
		} catch (error) {
			server.off('error', onError);
			reject(error);
		}
	});
}

function isLoopbackListenBlocked(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === 'EPERM' || code === 'EACCES';
}

async function startFakeRuntime(
	t: TestContext,
	options: { authenticated?: boolean; interruptPrompt?: boolean } = {},
): Promise<FakeRuntime | null> {
	if (LOOPBACK_E2E_DISABLED) {
		t.skip('Local TCP listen is not available in this sandbox.');
		return null;
	}

	const requests: RecordedRequest[] = [];
	const prompts: any[] = [];
	const socketAuths: any[] = [];
	const joinedChats: any[] = [];
	const approvalResponses: any[] = [];
	const elicitationResponses: any[] = [];
	let workspaceRoot: string | null = null;
	let workspaceKey: string | null = null;
	let cwd: string | null = null;
	let composerPreferences = {
		mode: null,
		llm_id: null,
		extra_tool_server_ids: [],
		disabled_mcp_server_ids: [],
	};
	let clientContext: any = {
		host_client: 'cli',
		client_name: 'cairnly-cli',
		platform: process.platform,
		shell: null,
	};
	let messages: Array<Record<string, unknown>> = [];
	let lastReply = '';

	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? '/', 'http://127.0.0.1');
		const method = request.method ?? 'GET';
		const path = url.pathname;

		try {
			if (method === 'GET' && path === '/health') {
				jsonResponse(response, 200, {
					ok: true,
					version: RUNTIME_VERSION,
					pid: process.pid,
					api_version: 2,
					features: {
						composer_preferences: true,
						store_proxy: true,
						streaming_text_delta: true,
					},
				});
				return;
			}

			if (method === 'GET' && path === '/ready') {
				jsonResponse(response, 200, { ok: true });
				return;
			}

			if (method === 'GET' && path === '/api/auth/whoami') {
				if (options.authenticated === false) {
					jsonResponse(response, 401, { code: 'unauthorized', message: 'Not logged in.' });
					return;
				}
				jsonResponse(response, 200, {
					id: 'user_cli_e2e',
					username: 'cli-e2e',
					email: 'cli-e2e@example.test',
				});
				return;
			}

			const body = method === 'GET' ? null : await readJsonBody(request);
			requests.push({ method, path, body });

			if (method === 'POST' && path === '/api/workspaces') {
				workspaceRoot = typeof body?.workspace_root === 'string' ? body.workspace_root : null;
				workspaceKey = typeof body?.workspace_key === 'string' ? body.workspace_key : null;
				cwd = typeof body?.cwd === 'string' ? body.cwd : null;
				clientContext = body?.client_context ?? clientContext;
				jsonResponse(response, 200, {
					workspace_id: WORKSPACE_ID,
					workspace_root: workspaceRoot,
					workspace_key: workspaceKey,
					cwd,
					mcp_config_path: body?.mcp_config_path ?? null,
					tools: [],
					warnings: [],
					created_at: NOW,
					updated_at: NOW,
					last_accessed_at: NOW,
				});
				return;
			}

			const chatsPath = `/api/workspaces/${WORKSPACE_ID}/chats`;
			if (method === 'GET' && path === `${chatsPath}/latest`) {
				jsonResponse(response, 200, null);
				return;
			}

			if (method === 'POST' && path === chatsPath) {
				composerPreferences = body?.composer_preferences ?? composerPreferences;
				clientContext = body?.client_context ?? clientContext;
				jsonResponse(response, 200, chatSummary({ workspaceRoot, composerPreferences, clientContext }));
				return;
			}

			if (method === 'GET' && path === `${chatsPath}/${CHAT_ID}`) {
				jsonResponse(response, 200, {
					...chatSummary({ workspaceRoot, composerPreferences, clientContext }),
					messages,
				});
				return;
			}

			jsonResponse(response, 404, { code: 'not_found', message: `No fake route for ${method} ${path}` });
		} catch (error) {
			jsonResponse(response, 500, {
				code: 'fake_runtime_error',
				message: error instanceof Error ? error.message : String(error),
			});
		}
	});

	const wss = new WebSocketServer({ server, path: '/socket.io/' });
	wss.on('connection', (socket: any) => {
		socket.send('0{"sid":"fake-engine-sid","upgrades":[],"pingInterval":60000,"pingTimeout":30000,"maxPayload":1000000}');

		socket.on('message', (raw: Buffer) => {
			const packet = raw.toString('utf8');
			if (packet === '3') {
				return;
			}

			if (packet.startsWith('40')) {
				const authPayload = packet.slice(2);
				if (authPayload.trim()) {
					socketAuths.push(JSON.parse(authPayload));
				}
				socket.send('40{"sid":"fake-socket-sid"}');
				return;
			}

			const decoded = decodeSocketEvent(packet);
			if (!decoded) {
				return;
			}

			if (decoded.event === 'join_chat') {
				joinedChats.push(decoded.data);
				ackSocketEvent(socket, decoded.ackId, { status: 'joined', active_stream_id: null });
				return;
			}

			if (decoded.event === 'prompt') {
				prompts.push(decoded.data);
				const prompt = typeof decoded.data?.prompt === 'string' ? decoded.data.prompt : '';
				const reply = `Fake runtime reply: ${prompt}`;
				lastReply = reply;
				messages = [
					messageRecord('user', prompt, 1),
					messageRecord('assistant', reply, 2),
				];

				ackSocketEvent(socket, decoded.ackId, { accepted: true, stream_id: STREAM_ID });
				setTimeout(() => {
					if (options.interruptPrompt) {
						emitSocketEvent(socket, 'approval_request', {
							chat_id: CHAT_ID,
							stream_id: STREAM_ID,
							seq: 1,
							request_id: 'approval_cli_e2e',
							tool_calls: [
								{
									tool_call_id: 'tc_question',
									tool_name: 'ask_user_question',
									args: {
										questions: [
											{
												question: 'Choose deployment target',
												options: ['staging', 'production'],
												recommended: 'staging',
											},
										],
									},
								},
							],
						});
						emitSocketEvent(socket, 'elicitation_request', {
							chat_id: CHAT_ID,
							stream_id: STREAM_ID,
							seq: 2,
							elicitation_id: 'elicitation_cli_e2e',
							server_alias: 'calendar',
							mode: 'form',
							message: 'Pick a meeting time',
							requested_schema: {
								type: 'object',
								properties: {
									time: { type: 'string' },
								},
							},
							url: null,
						});
						return;
					}
					emitSocketEvent(socket, 'text_delta', {
						chat_id: CHAT_ID,
						stream_id: STREAM_ID,
						seq: 1,
						text: reply,
					});
					emitSocketEvent(socket, 'done', {
						chat_id: CHAT_ID,
						stream_id: STREAM_ID,
						seq: 2,
					});
				}, 0);
				return;
			}

			if (decoded.event === 'approval_response') {
				approvalResponses.push(decoded.data);
				if (
					options.interruptPrompt &&
					approvalResponses.length > 0 &&
					elicitationResponses.length > 0
				) {
					emitSocketEvent(socket, 'text_delta', {
						chat_id: CHAT_ID,
						stream_id: STREAM_ID,
						seq: 3,
						text: lastReply || 'Fake runtime reply',
					});
					emitSocketEvent(socket, 'done', {
						chat_id: CHAT_ID,
						stream_id: STREAM_ID,
						seq: 4,
					});
				}
				return;
			}

			if (decoded.event === 'elicitation_response') {
				elicitationResponses.push(decoded.data);
				if (
					options.interruptPrompt &&
					approvalResponses.length > 0 &&
					elicitationResponses.length > 0
				) {
					emitSocketEvent(socket, 'text_delta', {
						chat_id: CHAT_ID,
						stream_id: STREAM_ID,
						seq: 3,
						text: lastReply || 'Fake runtime reply',
					});
					emitSocketEvent(socket, 'done', {
						chat_id: CHAT_ID,
						stream_id: STREAM_ID,
						seq: 4,
					});
				}
			}
		});
	});

	let port: number;
	try {
		port = await listenOnLoopback(server);
	} catch (error) {
		if (isLoopbackListenBlocked(error)) {
			t.skip('Local TCP listen is not available in this sandbox.');
			await new Promise<void>((resolve) => {
				wss.close(() => resolve());
			});
			await new Promise<void>((resolve) => {
				try {
					server.close(() => resolve());
				} catch {
					resolve();
				}
			});
			return null;
		}
		throw error;
	}

	return {
		url: `http://127.0.0.1:${String(port)}`,
		port,
		requests,
		prompts,
		socketAuths,
		joinedChats,
		approvalResponses,
		elicitationResponses,
		async close() {
			for (const client of wss.clients) {
				client.close();
			}
			await new Promise<void>((resolve) => {
				wss.close(() => resolve());
			});
			await new Promise<void>((resolve, reject) => {
				server.close((error) => {
					if (error) {
						reject(error);
						return;
					}
					resolve();
				});
			});
		},
	};
}

async function runCli(args: string[], options: { cwd: string; runtimeUrl: string }): Promise<CliResult> {
	return await new Promise<CliResult>((resolve, reject) => {
		const child = spawn(
			process.execPath,
			['--import', TSX_LOADER, CLI_ENTRY, ...args],
			{
				cwd: options.cwd,
				env: {
					...process.env,
					FORCE_COLOR: '0',
					NO_COLOR: '1',
					CAIRNLY_RUNTIME_NO_RELOAD: '1',
					CAIRNLY_RUNTIME_URL: options.runtimeUrl,
				},
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		);
		let stdout = '';
		let stderr = '';
		let settled = false;

		const timeout = setTimeout(() => {
			if (settled) {
				return;
			}
			settled = true;
			child.kill('SIGKILL');
			reject(new Error(`CLI command timed out: cairnly ${args.join(' ')}`));
		}, 15_000);

		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk: string) => {
			stderr += chunk;
		});
		child.on('error', (error) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeout);
			reject(error);
		});
		child.on('close', (status, signal) => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeout);
			resolve({ status, signal, stdout, stderr });
		});
	});
}

async function makeWorkspace(t: TestContext): Promise<string> {
	const workspaceDir = await realpath(await mkdtemp(join(tmpdir(), 'cairnly-cli-e2e-')));
	t.after(async () => {
		await rm(workspaceDir, { recursive: true, force: true });
	});
	return workspaceDir;
}

test('CLI runtime status can attach to an existing runtime URL', async (t) => {
	const runtime = await startFakeRuntime(t);
	if (!runtime) {
		return;
	}
	t.after(runtime.close);

	const result = await runCli(['runtime', 'status', '--json'], {
		cwd: await makeWorkspace(t),
		runtimeUrl: runtime.url,
	});

	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stderr, '');
	const payload = JSON.parse(result.stdout);
	assert.equal(payload.running, true);
	assert.equal(payload.healthy, true);
	assert.equal(payload.port, runtime.port);
	assert.equal(payload.version, RUNTIME_VERSION);
});

test('CLI run exits with login guidance when not authenticated', async (t) => {
	const runtime = await startFakeRuntime(t, { authenticated: false });
	if (!runtime) {
		return;
	}
	t.after(runtime.close);

	const result = await runCli(['run', '--json', 'hello'], {
		cwd: await makeWorkspace(t),
		runtimeUrl: runtime.url,
	});

	assert.equal(result.status, 1);
	assert.equal(result.stdout, '');
	assert.equal(result.stderr, `${NOT_LOGGED_IN_MESSAGE}\n`);
	assert.equal(
		runtime.requests.some((request) => request.method === 'POST' && request.path === '/api/workspaces'),
		false,
	);
});

test('CLI run performs workspace registration, socket prompt, and JSON output end to end', async (t) => {
	const runtime = await startFakeRuntime(t);
	if (!runtime) {
		return;
	}
	t.after(runtime.close);
	const workspaceDir = await makeWorkspace(t);

	const result = await runCli([
		'run',
		'--mode',
		'chat',
		'--model',
		'gpt-5.4',
		'--tool',
		'docs',
		'--json',
		'hello',
		'integration',
	], {
		cwd: workspaceDir,
		runtimeUrl: runtime.url,
	});

	assert.equal(result.status, 0, result.stderr);
	const payload = JSON.parse(result.stdout);
	assert.equal(payload.chatId, CHAT_ID);
	assert.equal(payload.prompt, 'hello integration');
	assert.equal(payload.assistant, 'Fake runtime reply: hello integration');
	assert.equal(payload.messages.at(-1)?.role, 'assistant');

	const workspaceRequest = runtime.requests.find(
		(request) => request.method === 'POST' && request.path === '/api/workspaces',
	);
	assert.equal(workspaceRequest?.body?.workspace_root, workspaceDir);
	assert.equal(workspaceRequest?.body?.cwd, workspaceDir);
	assert.equal(workspaceRequest?.body?.client_context?.host_client, 'cli');
	assert.equal(workspaceRequest?.body?.client_context?.client_name, 'cairnly-cli');
	assert.equal(workspaceRequest?.body?.restore_archived, true, 'An explicit CLI invocation must reopen a removed folder');

	assert.deepEqual(runtime.joinedChats, [{ chat_id: CHAT_ID }]);
	assert.equal(runtime.socketAuths[0]?.clientName, 'cli');
	assert.equal(runtime.prompts.length, 1);
	assert.equal(runtime.prompts[0]?.chat_id, CHAT_ID);
	assert.equal(runtime.prompts[0]?.prompt, 'hello integration');
	assert.equal(runtime.prompts[0]?.harness_mode, 'chat');
	assert.equal(runtime.prompts[0]?.llm_id, 'gpt-5.4');
	assert.deepEqual(runtime.prompts[0]?.extra_tool_server_ids, ['docs']);
});

test('CLI run auto-declines runtime questions and elicitations in headless mode', async (t) => {
	const runtime = await startFakeRuntime(t, { interruptPrompt: true });
	if (!runtime) {
		return;
	}
	t.after(runtime.close);
	const workspaceDir = await makeWorkspace(t);

	const result = await runCli(['run', '--json', 'handle', 'interrupts'], {
		cwd: workspaceDir,
		runtimeUrl: runtime.url,
	});

	assert.equal(result.status, 0, result.stderr);
	const payload = JSON.parse(result.stdout);
	assert.equal(payload.assistant, 'Fake runtime reply: handle interrupts');
	assert.match(result.stderr, /Auto-denying approval request approval_cli_e2e/);
	assert.match(result.stderr, /Choose deployment target/);
	assert.match(result.stderr, /Auto-declining elicitation from calendar: Pick a meeting time/);

	assert.deepEqual(runtime.approvalResponses, [
		{
			request_id: 'approval_cli_e2e',
			decisions: {},
			answers: {
				tc_question: {
					cancelled: true,
					message: 'User cancelled.',
				},
			},
		},
	]);
	assert.deepEqual(runtime.elicitationResponses, [
		{
			elicitation_id: 'elicitation_cli_e2e',
			action: 'decline',
		},
	]);
});

test('CLI run registers the git repository root while preserving cwd', async (t) => {
	const runtime = await startFakeRuntime(t);
	if (!runtime) {
		return;
	}
	t.after(runtime.close);
	const workspaceDir = await makeWorkspace(t);
	const nestedDir = join(workspaceDir, 'packages', 'cli');
	await mkdir(join(workspaceDir, '.git'), { recursive: true });
	await mkdir(nestedDir, { recursive: true });

	const result = await runCli(['run', '--json', 'hello', 'from', 'nested'], {
		cwd: nestedDir,
		runtimeUrl: runtime.url,
	});

	assert.equal(result.status, 0, result.stderr);
	const workspaceRequest = runtime.requests.find(
		(request) => request.method === 'POST' && request.path === '/api/workspaces',
	);
	assert.equal(workspaceRequest?.body?.workspace_root, workspaceDir);
	assert.equal(workspaceRequest?.body?.cwd, nestedDir);
	assert.deepEqual(workspaceRequest?.body?.client_context?.workspace_roots, [workspaceDir]);
});
