import process from 'node:process';

import {
	buildDenyApprovalResponse,
	fetchChat,
	formatApprovalCallSummary,
	isQuestionApprovalCall,
	pendingApprovalFromEvent,
	parseApprovalQuestions,
	resolveWorkspaceBinding,
	resolveWorkspaceChatSession,
	restoreStructuredMessages,
	type StructuredMessage,
	StructuredMessageBuilder,
} from 'cairnly-runtime-bindings';
import { ChatSocket, ResumableSession } from 'cairnly-runtime-bindings/streaming';

import type { RunCommandOptions } from './cli-command.js';
import { requireAuthenticated } from './auth-guard.js';
import { bootstrapRuntime } from './bootstrap.js';
import { renderMarkdownToTerminal } from './markdown.js';

type RunResult = {
	chatId: string;
	prompt: string;
	assistant: string;
	messages: StructuredMessage[];
	output: 'text' | 'markdown' | 'json';
};

function renderMarkdown(messages: StructuredMessage[]): string {
	const chunks: string[] = [];
	for (const message of messages) {
		if (message.role === 'user') {
			chunks.push(`## User\n\n${message.content}`);
			continue;
		}
		if (message.role !== 'assistant') {
			continue;
		}
		chunks.push('## Assistant');
		for (const part of message.contentParts) {
			if (part.type === 'text' && part.content.trim()) {
				chunks.push(`\n${part.content}`);
				continue;
			}
			if (part.type === 'reasoning' && part.content.trim()) {
				chunks.push(`\n### Reasoning\n\n${part.content}`);
				continue;
			}
			if (part.type === 'tool_call') {
				chunks.push(
					`\n### Tool: ${part.name}\n\nState: ${part.state}\n\n\`\`\`json\n${part.args || '{}'}\n\`\`\``,
				);
				if (part.output?.trim()) {
					chunks.push(`\n#### Output\n\n\`\`\`\n${part.output}\n\`\`\``);
				}
				if (part.mcpApp) {
					chunks.push(`\n[MCP App available: ${part.mcpApp.resourceUri}]`);
				}
				continue;
			}
			if (part.type === 'tool_result') {
				chunks.push(`\n### Tool Result: ${part.name}\n\n\`\`\`\n${part.output}\n\`\`\``);
				if (part.mcpApp) {
					chunks.push(`\n[MCP App available: ${part.mcpApp.resourceUri}]`);
				}
			}
			if (part.type === 'elicitation') {
				chunks.push(
					`\n### Elicitation Request (${part.state})\n\n${part.message}`,
				);
			}
		}
	}
	return chunks.join('\n').trim();
}

function lastAssistantText(messages: StructuredMessage[]): string {
	const assistant = [...messages].reverse().find((message) => message.role === 'assistant');
	return assistant?.content || '';
}

async function resolveChat(
	runtimeUrl: string,
	options: RunCommandOptions,
): Promise<{ workspaceId: string; chatId: string }> {
	const cwd = process.cwd();
	const binding = resolveWorkspaceBinding({
		cwd,
		hostClient: 'cli',
		clientName: 'cairnly-cli',
		platform: process.platform,
		shell: process.env.SHELL ?? null,
		preferGitRoot: true,
	});

	const session = await resolveWorkspaceChatSession({
		runtimeUrl,
		binding,
		restoreArchived: true,
		chatId: options.chatId,
		composerPreferences: {
			mode: null,
			llm_id: null,
			extra_tool_server_ids: [],
			disabled_mcp_server_ids: [],
		},
	});
	return { workspaceId: session.workspaceId, chatId: session.chat.chat_id };
}

async function executeHeadless(runtimeUrl: string, options: RunCommandOptions): Promise<RunResult> {
	const { workspaceId, chatId } = await resolveChat(runtimeUrl, options);
	const builder = new StructuredMessageBuilder();

	// Connect via Socket.IO (single prompt, then disconnect)
	const socket = new ChatSocket({ url: runtimeUrl });

	// Wait for connection
	await new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => reject(new Error('Socket.IO connection timeout')), 10000);
		if (socket.connected) {
			clearTimeout(timeout);
			resolve();
		} else {
			const interval = setInterval(() => {
				if (socket.connected) {
					clearInterval(interval);
					clearTimeout(timeout);
					resolve();
				}
			}, 50);
		}
	});

	try {
		const session = new ResumableSession(socket, chatId, builder);

		session.onChange = (_messages, event) => {
			if (event?.type === 'approval_request') {
				const approval = pendingApprovalFromEvent(event);
				if (approval) {
					const summary = approval.tool_calls
						.map((call) => {
							if (isQuestionApprovalCall(call)) {
								const questions = parseApprovalQuestions(call.args);
								return questions.length > 0
									? questions.map((question) => question.question).join('; ')
									: 'runtime question';
							}
							return formatApprovalCallSummary(call);
						})
						.join(', ');
					process.stderr.write(
						`[headless] Auto-denying approval request ${approval.request_id}${summary ? `: ${summary}` : ''}\n`,
					);
					const payload = buildDenyApprovalResponse(approval.tool_calls);
					session.respondToApproval(approval.request_id, payload.decisions, payload.answers);
				}
			}
			if (event?.type === 'elicitation_request' && 'elicitation_id' in event) {
				process.stderr.write(
					`[headless] Auto-declining elicitation from ${(event as any).server_alias}: ${(event as any).message}\n`,
				);
				session.respondToElicitation((event as any).elicitation_id, 'decline');
			}
		};

		await session.join();
		if (session.status === 'idle') {
			await session.sendPrompt(options.prompt, {
				mode: 'append',
				harness_mode: options.mode,
				llm_id: options.llmId,
				extra_tool_server_ids: options.toolIds,
			});
		}
		await session.waitForTerminal();
		session.dispose();
	} finally {
		socket.close();
	}

	const record = await fetchChat(runtimeUrl, workspaceId, chatId);
	const assistant =
		lastAssistantText(builder.getMessages()) || lastAssistantText(restoreStructuredMessages(record.messages));

	return {
		chatId,
		prompt: options.prompt,
		assistant,
		messages: builder.getMessages(),
		output: options.output,
	};
}

export async function runHeadlessCommand(
	options: RunCommandOptions,
): Promise<void> {
	const bootstrap = await bootstrapRuntime();
	if (!bootstrap.runtimeUrl) {
		process.stderr.write(`${bootstrap.runtimeError ?? 'The local runtime is not available.'}\n`);
		process.exitCode = 1;
		return;
	}
	const runtimeUrl = bootstrap.runtimeUrl;
	if (!await requireAuthenticated(runtimeUrl)) {
		process.exitCode = 1;
		return;
	}
	const result = await executeHeadless(runtimeUrl, options);

	if (options.json || options.output === 'json') {
		process.stdout.write(
			`${JSON.stringify(
				{
					chatId: result.chatId,
					prompt: result.prompt,
					assistant: result.assistant,
					messages: result.messages,
				},
				null,
				2,
			)}\n`,
		);
		return;
	}

	if (options.output === 'markdown') {
		const raw = renderMarkdown(result.messages);
		process.stdout.write(`${renderMarkdownToTerminal(raw)}\n`);
		return;
	}

	process.stdout.write(`${result.assistant}\n`);
}
