import { homedir } from 'node:os';
import process from 'node:process';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Static, Text, useApp, useInput, useStdin, useStdout } from 'ink';
import {
	buildToolInventory,
	buildDenyApprovalResponse,
	buildQuestionAnswerResponse,
	buildChatContextIndicatorModel,
	buildToolApprovalResponse,
	ChatOperations,
	fetchLoginUrl,
	fetchInstalledSkills,
	fetchStoreLlms,
	fetchStoreMcpServers,
	fetchWhoami,
	logoutUser,
	compactChat,
	openChatRecord,
	resolveComposerPreferences,
	resolveWorkspaceBinding,
	resolveWorkspaceChatSession,
	restoreRecordMessages,
	resolveValidLlmId,
	sanitizeRuntimeDisplayText,
	formatWorkspaceSessionStatusLine,
	StructuredMessageBuilder,
	formatApprovalCallSummary,
	isQuestionApprovalCall,
	isMcpServerEnabledByPreferences,
	pendingApprovalFromEvent,
	parseApprovalQuestions,
	toggleMcpServerPreference,
	type AuthUser,
	type ChatSummary,
	type ChatRecord,
	type ComposerPreferences,
	type ContentPart,
	type PendingApproval,
	type ResolveComposerPayload,
	type SkillInfo,
	type StoreLlm,
	type StoreMcpServer,
	type RuntimeStreamEvent,
	type StructuredMessage,
} from 'cairnly-runtime-bindings';
import { ChatSocket, ResumableSession } from 'cairnly-runtime-bindings/streaming';
import {
	builtInRuntimeModeOptions,
	isBuiltInRuntimeModeId,
	labelForRuntimeMode,
} from 'cairnly-runtime-bindings/composer-modes';
import { isInstalledSkillSlash } from 'cairnly-runtime-bindings/composer-suggestions';
import {
	applySubAgentEventToTasks,
	formatSubAgentEventLine,
	type SubAgentTaskMap,
} from 'cairnly-runtime-bindings/sub-agent';

import { openExternalUrl } from './api.js';
import { NOT_LOGGED_IN_MESSAGE, requireAuthenticated } from './auth-guard.js';
import {
	AUTO_MODE_SELECTION,
	compactDoneNotice,
	compactProgressNotice,
	modeSelectionLabel,
	buildDefaultComposerPreferences,
	buildLlmPreferences,
	buildModeChangePreferences,
	getOverrideBlockReason,
	helpLines,
	parseSlashCommand,
	type SlashCommand,
} from './commands.js';
import { openPromptInExternalEditor } from './editor.js';
import { applyPromptSuggestion, buildPromptSuggestions, type PromptSuggestion } from './suggestions.js';
import {
	advanceTranscript,
	createTranscriptState,
	finalizeTranscript,
	reflowTranscript,
	type TranscriptState,
} from './transcript.js';
import { ComposerPane, type RuntimeRequestPanel } from './tui/composer.js';
import {
	createBuffer,
	deleteBackward,
	insertText,
	moveCursor,
	moveCursorEnd,
	moveCursorHome,
	moveCursorLineDown,
	moveCursorLineUp,
	type PromptBuffer,
} from './tui/prompt-buffer.js';
import { parseHomeEnd } from './tui/home-end-keys.js';
import {
	browseNewer,
	browseOlder,
	initialHistoryState,
	recordEdit,
	recordSubmit,
	replaceHistory,
	type HistoryState,
} from './tui/history-browse.js';

// New sessions start from these. `auto_mode` follows CAIRNLY_AUTO_MODE (on by
// default) so a terminal run gets approve-for-me out of the box; `/auto off`
// turns it off for the rest of the session.
const AUTO_PREFERENCES: ComposerPreferences = buildDefaultComposerPreferences();

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Identifies the chat a transcript belongs to. Printing is per chat: reloading
 * the chat on screen must not reprint what it already printed, while another
 * chat's history is printed once, below what is already shown.
 */
function sessionKeyOf(session: ChatSummary | null): string {
	return session?.chat_id ?? '';
}

function shortenPath(fullPath: string): string {
	const home = homedir();
	if (fullPath.startsWith(home)) {
		return `~${fullPath.slice(home.length)}`;
	}
	return fullPath;
}

function readTerminalSize(stdout: NodeJS.WriteStream): { columns: number; rows: number } {
	return {
		columns: stdout.columns ?? 80,
		rows: stdout.rows ?? 24,
	};
}

/**
 * Rows the live area may use before its head is printed instead.
 *
 * The composer, its status bar and the notice line need the rest of the screen.
 * A live area as tall as the terminal is what makes Ink clear the screen — and
 * the scrollback — on every frame.
 */
function maxLiveRowsFor(rows: number): number {
	return Math.max(4, Math.min(16, rows - 10));
}

/**
 * Seed the prompt history from a restored chat's user messages (in order, last
 * 100, non-empty) so ↑/↓ history browsing works immediately after a restart.
 */
export function seedHistoryFromMessages(messages: StructuredMessage[]): string[] {
	const submitted = messages
		.filter((message) => message.role === 'user' && message.content.trim().length > 0)
		.map((message) => message.content.trim());
	const unique: string[] = [];
	for (const prompt of submitted) {
		if (unique[unique.length - 1] !== prompt) {
			unique.push(prompt);
		}
	}
	return unique.slice(-100);
}

function formatModeDisplayName(value: string): string {
	return sanitizeRuntimeDisplayText(value);
}

function formatModeLabel(modeId: string | null | undefined): string {
	return labelForRuntimeMode(modeId, modeId ? formatModeDisplayName(modeId) : null);
}

/** Approve For Me is stored as (edit + auto_mode); label the pair, not the mode. */
function formatModeSelectionLabel(
	preferences: ComposerPreferences | undefined,
): string {
	if (!preferences) {
		return formatModeLabel(null);
	}
	return modeSelectionLabel(
		preferences,
		preferences.mode ? formatModeDisplayName(preferences.mode) : null,
	);
}

function formatLlmLabel(session: ChatSummary | null, resolved: ResolveComposerPayload | null): string {
	if (!session) {
		return 'loading';
	}
	if (session.composer_preferences.llm_id) {
		return (
			resolved?.selected_llm?.display_name ||
			resolved?.selected_llm?.llm_id ||
			session.composer_preferences.llm_id
		);
	}
	const defaultId = resolved?.default_llm?.display_name || resolved?.default_llm?.llm_id;
	if (defaultId) {
		return `Default (${defaultId})`;
	}
	return 'Default';
}

function formatChatLine(chat: ChatSummary, prefix: string): string {
	const title = chat.title?.trim() || chat.chat_id;
	const updated = chat.updated_at ? ` · ${chat.updated_at}` : '';
	return `${prefix} ${chat.chat_id} - ${title}${updated}`;
}

function formatChatList({
	recentChats,
	pinnedChats,
}: {
	recentChats: ChatSummary[];
	pinnedChats: ChatSummary[];
}): string {
	const lines: string[] = [];
	const seen = new Set<string>();
	for (const chat of pinnedChats) {
		seen.add(chat.chat_id);
		lines.push(formatChatLine(chat, '[pinned]'));
	}
	for (const chat of recentChats) {
		if (seen.has(chat.chat_id)) {
			continue;
		}
		lines.push(formatChatLine(chat, '[recent]'));
	}
	return lines.length > 0 ? lines.join('\n') : 'No chats found.';
}

function formatVariantList(variants: StructuredMessage[]): string {
	if (variants.length === 0) {
		return 'No variants found for that message.';
	}
	return variants
		.map((variant, index) => {
			const id = variant.messageId ?? variant.id;
			const model = variant.modelName ? ` · ${variant.modelName}` : '';
			const preview = variant.content.trim().replace(/\s+/g, ' ').slice(0, 96) || '(empty)';
			return `[${String(index + 1)}] ${id}${model} - ${preview}`;
		})
		.join('\n');
}

function formatApprovalNotice(pending: PendingApproval): string {
	const calls = pending.tool_calls.map((call) => {
		if (isQuestionApprovalCall(call)) {
			const questions = parseApprovalQuestions(call.args);
			if (questions.length === 0) {
				return '- Runtime question';
			}
			return questions.map((question) => `- ? ${question.question}`).join('\n');
		}
		return `- ${formatApprovalCallSummary(call)}`;
	});
	const questionCount = pending.tool_calls
		.filter((call) => isQuestionApprovalCall(call))
		.reduce((count, call) => count + Math.max(1, parseApprovalQuestions(call.args).length), 0);
	const header = questionCount > 0
		? questionCount === 1
			? 'Runtime question:'
			: `Runtime questions (${String(questionCount)}):`
		: pending.tool_calls.length === 1
		? 'Approval required:'
		: `Approval required for ${String(pending.tool_calls.length)} tool calls:`;
	const footer = questionCount > 0
		? `Use /answer <answer>${questionCount > 1 ? ' | <next answer>' : ''} or /deny.`
		: 'Use /approve, /approve workspace, or /deny.';
	return `${header}\n${calls.join('\n')}\n${footer}`;
}

type PendingElicitation = Extract<ContentPart, { type: 'elicitation' }>;

function formatElicitationNotice(pending: PendingElicitation): string {
	const source = pending.serverAlias ? ` from ${pending.serverAlias}` : '';
	const lines = [`Runtime request${source}:`, pending.message];
	if (pending.url) {
		lines.push(pending.url);
	}
	lines.push('Use /accept [json], /decline, or /cancel-request.');
	return lines.filter(Boolean).join('\n');
}

function pendingElicitationFromEvent(
	event: Extract<RuntimeStreamEvent, { type: 'elicitation_request' }>,
): PendingElicitation {
	return {
		type: 'elicitation',
		id: event.elicitation_id,
		serverAlias: event.server_alias,
		mode: event.mode,
		message: event.message,
		schema: event.requested_schema,
		url: event.url,
		state: 'pending',
	};
}

function buildRuntimeRequestPanel(
	pendingApproval: PendingApproval | null,
	pendingElicitation: PendingElicitation | null,
): RuntimeRequestPanel | null {
	if (pendingApproval) {
		const questionCalls = pendingApproval.tool_calls.filter((call) => isQuestionApprovalCall(call));
		const questions = questionCalls.flatMap((call) => parseApprovalQuestions(call.args));
		if (questions.length > 0) {
			return {
				kind: 'question',
				title: questions.length === 1 ? 'Runtime question' : `Runtime questions (${String(questions.length)})`,
				questions: questions.map((question) => ({
					question: question.question,
					options: question.options ?? undefined,
					recommended: question.recommended,
				})),
				footer: `Answer with /answer <answer>${questions.length > 1 ? ' | <next answer>' : ''} or deny with /deny.`,
			};
		}
		return {
			kind: 'approval',
			title: pendingApproval.tool_calls.length === 1
				? 'Approval required'
				: `Approval required (${String(pendingApproval.tool_calls.length)} calls)`,
			items: pendingApproval.tool_calls.map(formatApprovalCallSummary),
			footer: 'Use /approve, /approve workspace, or /deny.',
		};
	}

	if (pendingElicitation) {
		return {
			kind: 'elicitation',
			title: 'Runtime request',
			message: pendingElicitation.message,
			source: pendingElicitation.serverAlias,
			url: pendingElicitation.url,
			footer: 'Use /accept [json], /decline, or /cancel-request.',
		};
	}

	return null;
}

function parseElicitationContent(contentJson: string | null): Record<string, unknown> | undefined {
	if (!contentJson) {
		return undefined;
	}
	const parsed = JSON.parse(contentJson) as unknown;
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('Usage: /accept [json_object]');
	}
	return parsed as Record<string, unknown>;
}

export function SimpleChatApp({
	runtimeUrl,
	runtimeError,
	chatId: initialChatId,
}: {
	runtimeUrl: string | null;
	runtimeError: string | null;
	chatId?: string | null;
}) {
	const { exit } = useApp();
	const { setRawMode } = useStdin();
	const { stdout } = useStdout();
	const [terminalSize, setTerminalSize] = useState(() => readTerminalSize(stdout));
	const cwd = process.cwd();
	const workspaceBinding = useMemo(
		() =>
			resolveWorkspaceBinding({
				cwd,
				hostClient: 'cli',
				clientName: 'cairnly-cli',
				platform: process.platform,
				shell: process.env.SHELL ?? null,
				preferGitRoot: true,
			}),
		[cwd],
	);
	const chatOps = useMemo(() => new ChatOperations(), []);
	const builderRef = useRef(new StructuredMessageBuilder());
	const abortControllerRef = useRef<AbortController | null>(null);
	const socketRef = useRef<ChatSocket | null>(null);
	const subAgentTasksRef = useRef<SubAgentTaskMap>({});

	// Core state (~12 variables)
	const [notice, setNotice] = useState<string | null>('Connecting…');
	const [promptBuffer, setPromptBuffer] = useState<PromptBuffer>(() => createBuffer(''));
	const prompt = promptBuffer.text;
	const [workspaceId, setWorkspaceId] = useState<string | null>(null);
	const [session, setSession] = useState<ChatSummary | null>(null);
	const [messages, setMessages] = useState<StructuredMessage[]>([]);
	const [resolved, setResolved] = useState<ResolveComposerPayload | null>(null);
	const [isBusy, setIsBusy] = useState(false);
	const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
	const [pendingElicitation, setPendingElicitation] = useState<PendingElicitation | null>(null);
	const [user, setUser] = useState<AuthUser | null>(null);
	const [llms, setLlms] = useState<StoreLlm[]>([]);
	const [mcpServers, setMcpServers] = useState<StoreMcpServer[]>([]);
	const [installedSkills, setInstalledSkills] = useState<SkillInfo[]>([]);
	const [historyState, setHistoryState] = useState<HistoryState>(() => initialHistoryState(''));
	const historyStateRef = useRef(historyState);
	const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);
	const [suppressedSuggestionInput, setSuppressedSuggestionInput] = useState<string | null>(null);

	// The transcript: blocks already printed (rendered into <Static>, never
	// redrawn) and the one live block. A long turn is split as it streams so
	// the live block never grows taller than the terminal.
	const [transcript, setTranscript] = useState<TranscriptState>(() => createTranscriptState());
	const completedItems = transcript.frozen;
	const streamingBlock = transcript.live;

	// Read by the resize effect, which runs outside the render that produced
	// them: a resize must re-split the messages on screen, not a stale copy.
	const messagesRef = useRef<StructuredMessage[]>([]);
	const sessionRef = useRef<ChatSummary | null>(null);
	// Mirror the latest render values into refs *after* commit. Writing them
	// during render is what React Compiler rejects ("Cannot access refs during
	// render"): a render can be thrown away or replayed, which would leave the
	// ref holding a value the tree never committed. Every reader below runs in
	// an effect or event handler, so a post-commit mirror is what they want.
	useEffect(() => {
		historyStateRef.current = historyState;
		messagesRef.current = messages;
		sessionRef.current = session;
	});

	useEffect(() => {
		const handleResize = () => {
			const nextSize = readTerminalSize(stdout);
			setTerminalSize((current) => (
				current.columns === nextSize.columns && current.rows === nextSize.rows
					? current
					: nextSize
			));
		};
		handleResize();
		stdout.on('resize', handleResize);
		return () => {
			stdout.off('resize', handleResize);
		};
	}, [stdout]);

	// A resize reflows what is already on screen: the same live block occupies
	// more rows at a narrower width, so the split is recomputed for the new size.
	// Without this the live area silently grows past the terminal and Ink starts
	// clearing the screen — and its scrollback — on every frame.
	const { columns: terminalColumns, rows: terminalRows } = terminalSize;
	useEffect(() => {
		const current = messagesRef.current;
		if (current.length === 0) {
			return;
		}
		const options = {
			subAgentTasks: subAgentTasksRef.current,
			sessionKey: sessionKeyOf(sessionRef.current),
			columns: terminalColumns,
			maxLiveRows: maxLiveRowsFor(terminalRows),
		};
		setTranscript((previous) => reflowTranscript(previous, current, options));
	}, [terminalColumns, terminalRows]);

	const contextIndicator = useMemo(
		() => buildChatContextIndicatorModel({ chat: session, resolved, llms }),
		[session, resolved, llms],
	);

	const currentToolInventory = useMemo(
		() => session ? buildToolInventory(session, resolved, mcpServers) : null,
		[session, resolved, mcpServers],
	);
	const extraCatalogServers = useMemo(
		() => currentToolInventory?.extraToolOptions ?? mcpServers.filter(
			(s) => s.server_type !== 'artifact',
		),
		[currentToolInventory, mcpServers],
	);
	const promptSuggestions = useMemo(
		() => (
			suppressedSuggestionInput === prompt
				? []
				: buildPromptSuggestions({
					input: prompt,
					llms,
					mcpServers: extraCatalogServers,
					installedSkills,
					workspaceRoot: workspaceBinding.workspaceRoot || cwd,
				})
		),
		[
			cwd,
			extraCatalogServers,
			installedSkills,
			llms,
			prompt,
			suppressedSuggestionInput,
			workspaceBinding.workspaceRoot,
		],
	);

	useEffect(() => {
		if (selectedSuggestionIndex >= promptSuggestions.length && promptSuggestions.length > 0) {
			setSelectedSuggestionIndex(promptSuggestions.length - 1);
		}
		if (promptSuggestions.length === 0 && selectedSuggestionIndex !== 0) {
			setSelectedSuggestionIndex(0);
		}
	}, [promptSuggestions.length, selectedSuggestionIndex]);

	function updatePrompt(nextPrompt: string): void {
		setPromptBuffer(createBuffer(nextPrompt));
		setSuppressedSuggestionInput(null);
		setSelectedSuggestionIndex(0);
		// Any explicit prompt replacement (external editor, suggestion,
		// Escape) edits the shown text — fork it into the draft slot so it
		// survives leaving and re-entering history.
		setHistoryState((current) => recordEdit(current, nextPrompt));
	}

	function rememberPrompt(submitted: string): void {
		setHistoryState((current) => recordSubmit(current, submitted));
	}

	function browseHistory(direction: 'older' | 'newer'): void {
		const result = direction === 'older'
			? browseOlder(historyStateRef.current)
			: browseNewer(historyStateRef.current);
		if (result.load === null) {
			return;
		}
		setHistoryState(result);
		setPromptBuffer(createBuffer(result.load));
		setSuppressedSuggestionInput(result.browsingIndex === null ? null : result.load);
	}

	function acceptSuggestion(suggestion: PromptSuggestion | undefined): void {
		if (!suggestion) {
			return;
		}
		const nextPrompt = applyPromptSuggestion(prompt, suggestion);
		setPromptBuffer(createBuffer(nextPrompt, nextPrompt.length));
		setHistoryState((current) => recordEdit(current, nextPrompt));
		setSelectedSuggestionIndex(0);
		setSuppressedSuggestionInput(suggestion.keepOpen ? null : nextPrompt);
	}

	/**
	 * Publish the transcript for the current messages.
	 *
	 * A streaming assistant message is split where its content stops changing:
	 * the finished prefix goes to the printed transcript, the tail stays live.
	 * Without the split a long turn built a live block far taller than the
	 * terminal, and Ink answered by clearing the screen — and the scrollback —
	 * on every frame, which is why a long turn's closing summary went missing.
	 */
	function transcriptOptions(sessionKey = sessionKeyOf(session)): {
		subAgentTasks: SubAgentTaskMap;
		sessionKey: string;
		columns: number;
		maxLiveRows: number;
	} {
		const { columns, rows } = readTerminalSize(stdout);
		return {
			subAgentTasks: subAgentTasksRef.current,
			sessionKey,
			columns,
			maxLiveRows: maxLiveRowsFor(rows),
		};
	}

	function publishTranscript(nextMessages: StructuredMessage[], sessionKey = sessionKeyOf(session)): void {
		setTranscript((current) => advanceTranscript(current, nextMessages, transcriptOptions(sessionKey)));
	}

	function syncMessagesToCompleted(msgs: StructuredMessage[], sessionKey = sessionKeyOf(session)): void {
		setTranscript((current) => finalizeTranscript(current, msgs, transcriptOptions(sessionKey)));
	}

	function syncStreamingMessages(nextMessages: StructuredMessage[]): void {
		publishTranscript(nextMessages);
	}

	async function syncResolve(nextSession: ChatSummary): Promise<void> {
		if (!runtimeUrl) {
			return;
		}
		const payload = await resolveComposerPreferences(runtimeUrl, nextSession.composer_preferences);
		setResolved(payload);
	}

	async function loadChat(chatId: string): Promise<void> {
		if (!runtimeUrl || !workspaceId) {
			return;
		}
		const record = await openChatRecord(runtimeUrl, workspaceId, chatId);
		setSession(record);
		setPendingElicitation(null);
		subAgentTasksRef.current = {};
		const restored = restoreRecordMessages({
			...record,
			messages: record.messages ?? [],
		} as ChatRecord);
		builderRef.current.reset(restored);
		setMessages(builderRef.current.getMessages());
		// Reloading the chat that is already on screen (the end of a turn)
		// keeps its progress so nothing is printed twice; another chat is
		// printed as new history below what is already shown.
		syncMessagesToCompleted(builderRef.current.getMessages(), record.chat_id);
		setHistoryState((current) => replaceHistory(current, seedHistoryFromMessages(restored)));
		await syncResolve(record);
	}

	async function applyComposerPreferences(
		nextPreferences: ComposerPreferences,
		successMessage: string,
	): Promise<void> {
		if (!runtimeUrl || !session || !workspaceId) {
			return;
		}
		const { chat: updatedSession, resolved: nextResolved } = await chatOps.updateComposerPreferences(
			runtimeUrl,
			workspaceId,
			session.chat_id,
			nextPreferences,
		);
		setSession(updatedSession);
		setResolved(nextResolved);
		setNotice(successMessage);
	}

	async function runLoginFlow(): Promise<void> {
		if (!runtimeUrl) {
			return;
		}
		const existingUser = await fetchWhoami(runtimeUrl);
		if (existingUser) {
			setUser(existingUser);
			setNotice(`Already signed in as ${existingUser.name || existingUser.username || existingUser.id || 'user'}.`);
			return;
		}
		const authUrl = await fetchLoginUrl(runtimeUrl);
		const opened = await openExternalUrl(authUrl);
		setNotice(opened ? 'Opened browser for sign-in…' : `Sign in at: ${authUrl}`);
		for (let attempt = 0; attempt < 60; attempt += 1) {
			const authenticatedUser = await fetchWhoami(runtimeUrl);
			if (authenticatedUser) {
				setUser(authenticatedUser);
				setNotice(`Signed in as ${authenticatedUser.name || authenticatedUser.username || authenticatedUser.id || 'user'}.`);
				return;
			}
			await delay(1000);
		}
		setNotice(`Still waiting for login. ${authUrl}`);
	}

	function cancelStreaming(): void {
		abortControllerRef.current?.abort();
	}

	async function streamTurn(
		promptText: string,
		options: {
			composerPreferences?: ComposerPreferences;
			showUserMessage?: boolean;
			mode?: 'append' | 'edit' | 'regenerate';
			parentMessageId?: string | null;
			baseMessages?: StructuredMessage[];
		} = {},
	): Promise<void> {
		if (!runtimeUrl || !session) {
			return;
		}
		setIsBusy(true);
		setNotice(null);
		const controller = new AbortController();
		abortControllerRef.current = controller;

		try {
			// Ensure persistent socket is connected
			if (!socketRef.current?.connected) {
				socketRef.current = new ChatSocket({ url: runtimeUrl });
				await new Promise<void>((resolve) => {
					const interval = setInterval(() => {
						if (socketRef.current?.connected) {
							clearInterval(interval);
							resolve();
						}
					}, 50);
				});
			}
			const socket = socketRef.current;

			if (options.baseMessages) {
				builderRef.current.reset(options.baseMessages);
				const msgs = builderRef.current.getMessages();
				setMessages([...msgs]);
				syncMessagesToCompleted(msgs);
			}

			// Add optimistic user message
			if (options.showUserMessage !== false && promptText.trim()) {
				builderRef.current.addUserMessage(promptText.trim());
				const msgs = builderRef.current.getMessages();
				setMessages([...msgs]);
				syncStreamingMessages(msgs);
			}

			// Create a resumable session for this turn
			const resumable = new ResumableSession(socket, session.chat_id, builderRef.current);
			const onAbort = () => { resumable.cancel(); };
			controller.signal.addEventListener('abort', onAbort);

			resumable.onChange = (nextMessages: StructuredMessage[], event?: RuntimeStreamEvent) => {
				setMessages([...nextMessages]);
				if (event?.type === 'status' && 'message' in event && event.message) {
					setNotice(event.message as string);
				}
				if (event?.type === 'approval_request') {
					const approval = pendingApprovalFromEvent(event);
					setPendingApproval(approval);
					if (approval) {
						setNotice(formatApprovalNotice(approval));
					}
				}
				if (event?.type === 'done' || event?.type === 'error') {
					setPendingApproval(null);
					setPendingElicitation(null);
				}
				if (event?.type === 'sub_agent_event') {
					subAgentTasksRef.current = applySubAgentEventToTasks(subAgentTasksRef.current, event);
					const subAgentLine = formatSubAgentEventLine(event);
					if (subAgentLine) {
						setNotice(sanitizeRuntimeDisplayText(subAgentLine));
					}
				}
				if (event?.type === 'elicitation_request' && 'elicitation_id' in event) {
					const pending = pendingElicitationFromEvent(event);
					setPendingElicitation(pending);
					setNotice(formatElicitationNotice(pending));
				}
				syncStreamingMessages(nextMessages);
			};

			try {
				await resumable.join();
				// If no active stream found, send the prompt
				if (resumable.status === 'idle') {
					const composerPreferences = options.composerPreferences ?? session.composer_preferences;
					await resumable.sendPrompt(promptText, {
						mode: options.mode ?? 'append',
						parent_message_id: options.parentMessageId ?? undefined,
						harness_mode: composerPreferences.mode,
						llm_id: composerPreferences.llm_id,
						extra_tool_server_ids: composerPreferences.extra_tool_server_ids,
					});
				}
				await resumable.waitForTerminal();
			} finally {
				controller.signal.removeEventListener('abort', onAbort);
				resumable.dispose();
			}
			await loadChat(session.chat_id);
			setPendingApproval(null);
			setPendingElicitation(null);
			setNotice(null);
		} catch (error) {
			if (controller.signal.aborted) {
				setNotice('Cancelled.');
			} else {
				setNotice(error instanceof Error ? error.message : String(error));
			}
			const currentMessages = builderRef.current.getMessages();
			setMessages([...currentMessages]);
			syncMessagesToCompleted(currentMessages);
		} finally {
			abortControllerRef.current = null;
			setPendingApproval(null);
			setPendingElicitation(null);
			setIsBusy(false);
		}
	}

	function findMessage(messageId: string): { message: StructuredMessage; index: number } | null {
		const index = messages.findIndex((message) => message.id === messageId || message.messageId === messageId);
		if (index < 0) {
			return null;
		}
		return { message: messages[index], index };
	}

	function latestMessageForRetry(): { message: StructuredMessage; index: number } | null {
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message.role === 'user' || message.role === 'assistant') {
				return { message, index };
			}
		}
		return null;
	}

	function latestUserMessage(): { message: StructuredMessage; index: number } | null {
		for (let index = messages.length - 1; index >= 0; index -= 1) {
			const message = messages[index];
			if (message.role === 'user') {
				return { message, index };
			}
		}
		return null;
	}

	function retryTarget(messageId: string | null): { message: StructuredMessage; index: number } | null {
		let target = messageId ? findMessage(messageId) : latestMessageForRetry();
		if (!target) {
			return null;
		}
		if (target.message.role === 'assistant') {
			for (let index = target.index - 1; index >= 0; index -= 1) {
				const candidate = messages[index];
				if (candidate.role === 'user') {
					target = { message: candidate, index };
					break;
				}
			}
		}
		return target.message.role === 'user' ? target : null;
	}

	function editTarget(messageId: string | null): { message: StructuredMessage; index: number } | null {
		const target = messageId ? findMessage(messageId) : latestUserMessage();
		return target?.message.role === 'user' ? target : null;
	}

	async function createAndLoadChat(): Promise<ChatSummary | null> {
		if (!runtimeUrl || !workspaceId) {
			setNotice('Chat is still loading.');
			return null;
		}
		const created = await chatOps.createChat(
			runtimeUrl,
			workspaceId,
			workspaceBinding,
			session?.composer_preferences ?? AUTO_PREFERENCES,
		);
		await loadChat(created.chat_id);
		return created;
	}

	async function handleChatCommand(command: SlashCommand): Promise<boolean> {
		if (
			command.kind !== 'chatList' &&
			command.kind !== 'chatOpen' &&
			command.kind !== 'chatNew' &&
			command.kind !== 'chatRename' &&
			command.kind !== 'chatPin' &&
			command.kind !== 'chatArchive' &&
			command.kind !== 'chatFork' &&
			command.kind !== 'chatVariants' &&
			command.kind !== 'chatSelectVariant' &&
			command.kind !== 'chatRetry' &&
			command.kind !== 'chatEdit'
		) {
			return false;
		}
		if (!runtimeUrl || !workspaceId) {
			setNotice('Chat is still loading.');
			return true;
		}

		if (command.kind === 'chatList') {
			const result = await chatOps.refreshRecentChats(
				runtimeUrl,
				workspaceId,
				command.query ?? '',
			);
			setNotice(formatChatList(result));
			return true;
		}

		if (command.kind === 'chatOpen') {
			await loadChat(command.chatId);
			setNotice(`Opened chat ${command.chatId}.`);
			return true;
		}

		if (command.kind === 'chatNew') {
			const created = await createAndLoadChat();
			if (created) {
				setNotice(`Created chat ${created.chat_id}.`);
			}
			return true;
		}

		if (!session) {
			setNotice('Chat is still loading.');
			return true;
		}

		if (command.kind === 'chatRename') {
			const updated = await chatOps.renameChat(
				runtimeUrl,
				workspaceId,
				session.chat_id,
				command.title,
			);
			setSession(updated);
			setNotice(`Renamed chat to "${updated.title ?? command.title}".`);
			return true;
		}

		if (command.kind === 'chatPin') {
			await chatOps.pinChat(runtimeUrl, workspaceId, session.chat_id, command.pinned);
			await loadChat(session.chat_id);
			setNotice(command.pinned ? 'Chat pinned.' : 'Chat unpinned.');
			return true;
		}

		if (command.kind === 'chatArchive') {
			const archivedId = session.chat_id;
			await chatOps.archiveChat(runtimeUrl, workspaceId, archivedId);
			const created = await createAndLoadChat();
			setNotice(
				created
					? `Archived chat ${archivedId}. Created chat ${created.chat_id}.`
					: `Archived chat ${archivedId}.`,
			);
			return true;
		}

		if (command.kind === 'chatFork') {
			const forked = await chatOps.forkChat(
				runtimeUrl,
				workspaceId,
				session.chat_id,
				command.messageId,
			);
			await loadChat(forked.chat_id);
			setNotice(`Forked chat ${forked.chat_id}.`);
			return true;
		}

		if (command.kind === 'chatVariants') {
			const variants = await chatOps.loadVariants(
				runtimeUrl,
				workspaceId,
				session.chat_id,
				command.messageId,
			);
			setNotice(formatVariantList(variants));
			return true;
		}

		if (command.kind === 'chatSelectVariant') {
			await chatOps.selectVariant(runtimeUrl, workspaceId, session.chat_id, command.messageId);
			await loadChat(session.chat_id);
			setNotice('Switched message version.');
			return true;
		}

		if (command.kind === 'chatRetry') {
			const target = retryTarget(command.messageId);
			if (!target) {
				setNotice('No user message found to retry.');
				return true;
			}
			await streamTurn(target.message.content, {
				mode: 'regenerate',
				parentMessageId: target.message.messageId ?? target.message.id,
				showUserMessage: false,
				baseMessages: messages.slice(0, target.index + 1),
			});
			return true;
		}

		const target = editTarget(command.messageId);
		if (!target) {
			setNotice('No user message found to edit.');
			return true;
		}
		await streamTurn(command.content, {
			mode: 'edit',
			parentMessageId: target.message.messageId ?? target.message.id,
			baseMessages: messages.slice(0, target.index),
		});
		return true;
	}

	function handleApprovalCommand(command: SlashCommand): boolean {
		if (command.kind !== 'approve' && command.kind !== 'deny' && command.kind !== 'answer') {
			return false;
		}
		if (!pendingApproval) {
			setNotice('No approval request is pending.');
			return true;
		}
		const questionCalls = pendingApproval.tool_calls.filter((call) => isQuestionApprovalCall(call));
		if (command.kind === 'answer') {
			const questionCall = questionCalls[0];
			if (!questionCall) {
				setNotice('No runtime question is pending. Use /approve or /deny for tool calls.');
				return true;
			}
			const questions = parseApprovalQuestions(questionCall.args);
			const expected = Math.max(1, questions.length);
			if (command.answers.length !== expected) {
				setNotice(
					`Expected ${String(expected)} answer${expected === 1 ? '' : 's'}. ` +
					`Use /answer <answer>${expected > 1 ? ' | <next answer>' : ''}.`,
				);
				return true;
			}
			const payload = buildQuestionAnswerResponse(questionCall, command.answers);
			socketRef.current?.respondToApproval(
				pendingApproval.request_id,
				payload.decisions,
				payload.answers,
			);
			setPendingApproval(null);
			setNotice('Answered pending runtime question.');
			return true;
		}
		if (command.kind === 'approve' && questionCalls.length > 0) {
			setNotice('This request includes a runtime question. Use /answer <answer> or /deny.');
			return true;
		}
		const payload = command.kind === 'approve'
			? buildToolApprovalResponse(pendingApproval.tool_calls, true, { persist: command.persist })
			: buildDenyApprovalResponse(pendingApproval.tool_calls);
		socketRef.current?.respondToApproval(
			pendingApproval.request_id,
			payload.decisions,
			payload.answers,
		);
		setPendingApproval(null);
		setNotice(command.kind === 'approve' ? 'Approved pending tool calls.' : 'Denied pending request.');
		return true;
	}

	function handleElicitationCommand(command: SlashCommand): boolean {
		if (command.kind !== 'elicitation') {
			return false;
		}
		if (!pendingElicitation) {
			setNotice('No runtime request is pending.');
			return true;
		}
		let content: Record<string, unknown> | undefined;
		try {
			content = parseElicitationContent(command.contentJson);
		} catch (error) {
			setNotice(error instanceof Error ? error.message : String(error));
			return true;
		}
		if (!socketRef.current) {
			setNotice('Runtime socket is not connected.');
			return true;
		}
		socketRef.current.respondToElicitation(pendingElicitation.id, command.action, content);
		builderRef.current.updateElicitationState(
			pendingElicitation.id,
			command.action === 'accept' ? 'accepted' : command.action === 'decline' ? 'declined' : 'cancelled',
		);
		const currentMessages = builderRef.current.getMessages();
		setMessages([...currentMessages]);
		syncStreamingMessages(currentMessages);
		setPendingElicitation(null);
		setNotice(
			command.action === 'accept'
				? 'Accepted pending runtime request.'
				: command.action === 'decline'
				? 'Declined pending runtime request.'
				: 'Cancelled pending runtime request.',
		);
		return true;
	}

	async function handleSlashCommand(command: SlashCommand): Promise<void> {
		if (!runtimeUrl) {
			return;
		}
		if (command.kind !== 'login') {
			const currentUser = user ?? await requireAuthenticated(runtimeUrl);
			if (!currentUser) {
				exit();
				return;
			}
			if (!user) {
				setUser(currentUser);
			}
		}
		if (command.kind === 'invalid') {
			setNotice(command.message);
			return;
		}
		if (command.kind === 'help') {
			setNotice(helpLines().join('\n'));
			return;
		}
		if (command.kind === 'status') {
			const modeLabel = formatModeSelectionLabel(session?.composer_preferences);
			const llmLabel = formatLlmLabel(session, resolved);
			const toolCount = session?.composer_preferences?.extra_tool_server_ids.length ?? 0;
			const userLabel = user?.email || user?.name || user?.username || 'not signed in';
			const contextLabel = contextIndicator ? ` | Context: ${contextIndicator.shortLabel}` : '';
			const workspaceLine = formatWorkspaceSessionStatusLine({
				workspaceLabel: shortenPath(workspaceBinding.workspaceRoot || cwd),
				workspacePath: workspaceBinding.workspaceRoot || cwd,
				workspaceId,
				chatId: session?.chat_id ?? initialChatId ?? null,
				runtimeUrl,
				runtimeReady: Boolean(runtimeUrl && workspaceId && session),
				hasChat: Boolean(session),
			});
			setNotice([
				`Mode: ${modeLabel} | Model: ${llmLabel}${contextLabel}`,
				workspaceLine,
				`Tools: ${String(toolCount)} extra | User: ${userLabel}`,
			].join('\n'));
			return;
		}
		if (command.kind === 'login') {
			await runLoginFlow();
			return;
		}
		if (command.kind === 'logout') {
			if (!runtimeUrl) {
				return;
			}
			await logoutUser(runtimeUrl);
			setUser(null);
			process.stderr.write(`${NOT_LOGGED_IN_MESSAGE}\n`);
			exit();
			return;
		}
		if (command.kind === 'cancel') {
			cancelStreaming();
			return;
		}
		if (handleApprovalCommand(command)) {
			return;
		}
		if (handleElicitationCommand(command)) {
			return;
		}
		if (await handleChatCommand(command)) {
			return;
		}
		if (!session) {
			setNotice('Chat is still loading.');
			return;
		}
		if (isBusy) {
			setNotice('Wait for the current response to finish.');
			return;
		}

		// Compact command: summarise the conversation to reclaim context.
		if (command.kind === 'compact') {
			if (!runtimeUrl || !workspaceId || !session) {
				setNotice('Chat is still loading.');
				return;
			}
			// The request can wait on a model for minutes. Tick the elapsed time
			// so a slow compaction is visibly working rather than hung.
			const startedAt = Date.now();
			setNotice(compactProgressNotice(0));
			const ticker = setInterval(() => {
				setNotice(compactProgressNotice(Date.now() - startedAt));
			}, 1000);
			try {
				const result = await compactChat(runtimeUrl, workspaceId, session.chat_id);
				// The runtime rewrote the transcript, so the local builder holds
				// stale messages: reload before reporting success.
				await loadChat(session.chat_id);
				setNotice(compactDoneNotice(result.status, Date.now() - startedAt));
			} catch (error) {
				const seconds = String(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
				setNotice(
					`Compaction failed after ${seconds}s: ${error instanceof Error ? error.message : String(error)}`,
				);
			} finally {
				clearInterval(ticker);
			}
			return;
		}

		// Mode command
		if (command.kind === 'mode') {
			if (command.mode === null) {
				const modeList = [
					...builtInRuntimeModeOptions().map((mode) => `  ${mode.id} - ${mode.label}`),
					`  ${AUTO_MODE_SELECTION} - Approve For Me (a review model approves ordinary tool calls; destructive actions still ask)`,
				]
					.join('\n');
				setNotice(modeList || 'No modes available.');
				return;
			}
			if (
				command.mode !== AUTO_MODE_SELECTION
				&& !isBuiltInRuntimeModeId(command.mode)
			) {
				setNotice(`Unknown mode '${command.mode}'. Use /mode to list.`);
				return;
			}
			await applyComposerPreferences(
				buildModeChangePreferences(session.composer_preferences, command.mode),
				`Mode -> ${command.mode === AUTO_MODE_SELECTION ? 'Approve For Me' : formatModeLabel(command.mode)}`,
			);
			return;
		}

		// Model command
		if (command.kind === 'model') {
			if (command.llmId === null) {
				// List models
				const llmList = llms.map((l) => `  ${l.llm_id} — ${l.display_name || l.model_name || l.llm_id}`).join('\n');
				setNotice(llmList || 'No models available.');
				return;
			}
			// Agents no longer gate composer overrides, so nothing is blocked.
			const blockReason = getOverrideBlockReason(session.composer_preferences, true);
			if (blockReason) {
				setNotice(blockReason);
				return;
			}
			if (!llms.some((l) => l.llm_id === command.llmId)) {
				setNotice(`Unknown model '${command.llmId}'. Use /model to list.`);
				return;
			}
			await applyComposerPreferences(
				buildLlmPreferences(session.composer_preferences, command.llmId),
				command.llmId ? `Model → ${command.llmId}` : 'Model override cleared.',
			);
			return;
		}

		// Tool command
		if (command.kind === 'tool') {
			if (command.serverId === null) {
				// List tools
				const inventory = buildToolInventory(session, resolved, mcpServers);
				const lines: string[] = [];
				if (inventory.builtInToolServers.length > 0) {
					lines.push('Built-in:');
					for (const s of inventory.builtInToolServers) {
						lines.push(`  ${s.display_name || s.server_id}`);
					}
				}
				if (inventory.extraToolOptions.length > 0) {
					lines.push('Available:');
					for (const s of inventory.extraToolOptions) {
						const active = isMcpServerEnabledByPreferences(session.composer_preferences, s);
						lines.push(`  ${active ? '●' : '○'} ${s.server_id} — ${s.display_name || s.server_id}`);
					}
				}
				setNotice(lines.join('\n') || 'No tools available.');
				return;
			}
			// Toggle tool
			// Agents no longer gate composer overrides, so nothing is blocked.
			const blockReason = getOverrideBlockReason(session.composer_preferences, true);
			if (blockReason) {
				setNotice(blockReason);
				return;
			}
			const toolInventory = buildToolInventory(session, resolved, mcpServers);
			const toolServer = [
				...toolInventory.builtInToolOptions,
				...toolInventory.extraToolOptions,
			].find((server) => server.server_id === command.serverId);
			if (!toolServer) {
				setNotice(`Unknown tool '${command.serverId}'. Use /tool to list.`);
				return;
			}
			const isActive = isMcpServerEnabledByPreferences(session.composer_preferences, toolServer);
			await applyComposerPreferences(
				toggleMcpServerPreference(session.composer_preferences, toolServer, !isActive),
				isActive ? `Removed ${command.serverId}` : `Added ${command.serverId}`,
			);
		}
	}

	async function submitPrompt(rawValue: string): Promise<void> {
		if (!runtimeUrl || !session || !rawValue.trim()) {
			return;
		}
		const submitted = rawValue.trim();
		const command = parseSlashCommand(submitted);
		const skillPrompt = command?.kind === 'invalid' && isInstalledSkillSlash(submitted, installedSkills);
		if (isBusy && (!command || skillPrompt)) {
			setNotice('Wait for the current response to finish.');
			return;
		}
		rememberPrompt(submitted);
		setPromptBuffer(createBuffer(''));
		setSuppressedSuggestionInput(null);
		setSelectedSuggestionIndex(0);

		if (skillPrompt) {
			await streamTurn(submitted);
			return;
		}

		if (command) {
			await handleSlashCommand(command);
			return;
		}

		await streamTurn(submitted);
	}

	// Bootstrap: connect to runtime, restore/create chat, fetch config
	useEffect(() => {
		if (!runtimeUrl) {
			return;
		}
		let cancelled = false;

		void (async () => {
			try {
					const sessionResult = await resolveWorkspaceChatSession({
						runtimeUrl,
						binding: workspaceBinding,
						restoreArchived: true,
						composerPreferences: AUTO_PREFERENCES,
						chatId: initialChatId,
					});
					if (cancelled) {
						return;
					}
					setWorkspaceId(sessionResult.workspaceId);

					const record = sessionResult.chat;
				if (cancelled) {
					return;
				}
				setSession(record);
				setPendingApproval(null);
				setPendingElicitation(null);
				subAgentTasksRef.current = {};
				const restored = restoreRecordMessages({
					...record,
					messages: record.messages ?? [],
				} as ChatRecord);
				builderRef.current.reset(restored);
				setMessages(builderRef.current.getMessages());
				syncMessagesToCompleted(builderRef.current.getMessages(), record.chat_id);
				// Seed prompt history from the restored chat so ↑ works right
				// after a restart, before anything is submitted this session.
				setHistoryState((current) => replaceHistory(current, seedHistoryFromMessages(restored)));

				const [
					resolvedPayload,
					fetchedLlms,
					fetchedMcpServers,
					fetchedInstalledSkills,
					fetchedUser,
				] = await Promise.all([
					resolveComposerPreferences(runtimeUrl, record.composer_preferences),
					fetchStoreLlms(runtimeUrl),
					fetchStoreMcpServers(runtimeUrl),
						fetchInstalledSkills(runtimeUrl, sessionResult.workspaceId),
					fetchWhoami(runtimeUrl),
				]);
				if (cancelled) {
					return;
				}
					let nextSession: ChatSummary = record;
				let nextResolved = resolvedPayload;
				const defaultLlmId = resolveValidLlmId(fetchedLlms, record.composer_preferences.llm_id);
				if (defaultLlmId && defaultLlmId !== record.composer_preferences.llm_id) {
					const updated = await chatOps.updateComposerPreferences(
						runtimeUrl,
						sessionResult.workspaceId,
						record.chat_id,
						{
							...record.composer_preferences,
							llm_id: defaultLlmId,
						},
					);
					if (cancelled) {
						return;
					}
					nextSession = updated.chat;
					nextResolved = updated.resolved;
					setSession(nextSession);
				}
				setResolved(nextResolved);
				setLlms(fetchedLlms);
				setMcpServers(fetchedMcpServers);
				setInstalledSkills(fetchedInstalledSkills);
				setUser(fetchedUser);
				setNotice(null);

			} catch (error) {
				if (!cancelled) {
					setNotice(error instanceof Error ? error.message : String(error));
				}
			}
		})();

		return () => {
			cancelled = true;
			abortControllerRef.current?.abort();
		};
	}, [runtimeUrl, workspaceBinding, cwd, initialChatId]);

	// Input handling
	useInput((input, key) => {
		if (key.ctrl && input === 'c') {
			exit();
			return;
		}
		if (key.ctrl && input === 'x') {
			cancelStreaming();
			return;
		}
		if (key.ctrl && input === 'o') {
			const result = openPromptInExternalEditor(prompt, setRawMode);
			if (result.ok) {
				updatePrompt(result.value);
			} else {
				setNotice(result.error);
			}
			return;
		}
		if (key.ctrl && input === 'j') {
			updatePrompt(`${prompt}\n`);
			return;
		}
		if (key.escape) {
			updatePrompt('');
			setNotice(null);
			return;
		}
		if (key.tab) {
			if (promptSuggestions.length > 0) {
				acceptSuggestion(promptSuggestions[selectedSuggestionIndex]);
			}
			return;
		}

		if (promptSuggestions.length > 0) {
			if (key.upArrow) {
				setSelectedSuggestionIndex((c) =>
					c <= 0 ? promptSuggestions.length - 1 : c - 1,
				);
				return;
			}
			if (key.downArrow) {
				setSelectedSuggestionIndex((c) => (c + 1) % promptSuggestions.length);
				return;
			}
		}

		if (key.return) {
			if (promptSuggestions.length > 0) {
				acceptSuggestion(promptSuggestions[selectedSuggestionIndex]);
				return;
			}
			void submitPrompt(prompt);
			return;
		}

		// Cursor navigation — always available, even while suggestions are open.
		if (key.leftArrow) {
			setPromptBuffer((current) => moveCursor(current, -1));
			return;
		}
		if (key.rightArrow) {
			setPromptBuffer((current) => moveCursor(current, +1));
			return;
		}
		// Ctrl+A moves to line home, Ctrl+E to line end (readline conventions;
		// the external-editor binding is Ctrl+O above).
		if (key.ctrl && input === 'a') {
			setPromptBuffer((current) => moveCursorHome(current));
			return;
		}
		// Ctrl+E moves to line end (readline convention).
		if (key.ctrl && input === 'e') {
			setPromptBuffer((current) => moveCursorEnd(current));
			return;
		}
		// Ink 5 blanks `input` for home/end and never exposes key.home/key.end;
		// recognize the (ESC-stripped) sequence remainder instead.
		const homeEnd = parseHomeEnd(input);
		if (homeEnd === 'home') {
			setPromptBuffer((current) => moveCursorHome(current));
			return;
		}
		if (homeEnd === 'end') {
			setPromptBuffer((current) => moveCursorEnd(current));
			return;
		}

		// Up/Down: move the caret between lines of a multi-line prompt; on a
		// single-line prompt (or at the first/last line) they browse history.
		// The boundary check must run outside the state updater: React
		// updaters must be pure, and browseHistory's setStates would be
		// dropped as side effects inside one.
		if (key.upArrow) {
			const moved = moveCursorLineUp(promptBuffer);
			if (moved !== promptBuffer) {
				setPromptBuffer(moved);
			} else {
				browseHistory('older');
			}
			return;
		}
		if (key.downArrow) {
			const moved = moveCursorLineDown(promptBuffer);
			if (moved !== promptBuffer) {
				setPromptBuffer(moved);
			} else {
				browseHistory('newer');
			}
			return;
		}
		// macOS terminals send \x7f, which Ink parses as `delete` (not
		// `backspace`); both must delete backward to behave as users expect.
		if (key.backspace || key.delete) {
			setPromptBuffer((current) => {
				const next = deleteBackward(current);
				// Free typing/deleting must reach the history draft slot too,
				// otherwise entering history snapshots a stale draft and ↓
				// restores the placeholder instead of the unsent text.
				setHistoryState((h) => recordEdit(h, next.text));
				return next;
			});
			return;
		}
		if (input && !key.ctrl && !key.meta) {
			setPromptBuffer((current) => {
				const next = insertText(current, input);
				setHistoryState((h) => recordEdit(h, next.text));
				return next;
			});
		}
	});

	// Render
	const statusLine = runtimeError
		? `Runtime error: ${runtimeError}`
		: !runtimeUrl
			? 'Starting runtime…'
			: null;
	const requestPanel = buildRuntimeRequestPanel(pendingApproval, pendingElicitation);

	return (
		<Box flexDirection="column">
			{statusLine ? (
				<Text color="red">{statusLine}</Text>
			) : null}

			<Static items={completedItems}>
				{(item) => (
					<Box key={item.id} flexDirection="column">
						{item.block.lines.map((line, i) => (
							<Text
								key={`${item.id}-${String(i)}`}
								color={
									i === 0
										? item.block.role === 'user'
											? 'blueBright'
											: item.block.role === 'assistant'
												? 'greenBright'
												: 'yellow'
										: undefined
								}
								dimColor={line.dim}
							>
								{line.text}
							</Text>
						))}
						<Text> </Text>
					</Box>
				)}
			</Static>

			{streamingBlock ? (
				<Box flexDirection="column">
					{streamingBlock.lines.map((line, i) => (
						<Text
							key={`stream-${String(i)}`}
							color={i === 0 ? 'greenBright' : undefined}
							dimColor={line.dim}
						>
							{line.text}
						</Text>
					))}
					<Text> </Text>
				</Box>
			) : null}

			{notice ? (
				<Box marginBottom={0}>
					<Text color="gray" wrap="wrap">
						{notice}
					</Text>
				</Box>
			) : null}

			<ComposerPane
				value={prompt}
				cursor={promptBuffer.cursor}
				isBusy={isBusy}
				suggestions={promptSuggestions}
				selectedSuggestionIndex={selectedSuggestionIndex}
				statusBar={{
					workspace: shortenPath(workspaceBinding.workspaceRoot || cwd),
					model: `${formatModeSelectionLabel(session?.composer_preferences)} (${formatLlmLabel(session, resolved)})`,
					context: contextIndicator ? { label: contextIndicator.shortLabel, tone: contextIndicator.tone } : undefined,
				}}
				requestPanel={requestPanel}
				terminalSize={terminalSize}
			/>
		</Box>
	);
}
