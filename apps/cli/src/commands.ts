import type { ComposerPreferences } from './types.js';
import {
	buildExtraToolComposerPreferences,
	buildLlmComposerPreferences,
	buildNextComposerPreferences,
	getComposerOverrideBlockReason,
} from 'cairnly-runtime-bindings/composer-preferences';
import {
	DEFAULT_RUNTIME_MODE_ID,
	labelForRuntimeMode,
	normalizeRuntimeModeId,
} from 'cairnly-runtime-bindings/composer-modes';

export type SlashCommand =
	| { kind: 'help' }
	| { kind: 'cancel' }
	| { kind: 'compact' }
	| { kind: 'status' }
	| { kind: 'login' }
	| { kind: 'logout' }
	| { kind: 'approve'; persist: boolean }
	| { kind: 'deny' }
	| { kind: 'answer'; answers: string[] }
	| { kind: 'elicitation'; action: 'accept' | 'decline' | 'cancel'; contentJson: string | null }
	| { kind: 'chatList'; query: string | null }
	| { kind: 'chatOpen'; chatId: string }
	| { kind: 'chatNew' }
	| { kind: 'chatRename'; title: string }
	| { kind: 'chatPin'; pinned: boolean }
	| { kind: 'chatArchive' }
	| { kind: 'chatFork'; messageId: string }
	| { kind: 'chatVariants'; messageId: string }
	| { kind: 'chatSelectVariant'; messageId: string }
	| { kind: 'chatRetry'; messageId: string | null }
	| { kind: 'chatEdit'; messageId: string | null; content: string }
	| { kind: 'mode'; mode: string | null }
	| { kind: 'model'; llmId: string | null }
	| { kind: 'tool'; serverId: string | null }
	| { kind: 'invalid'; message: string };

function normalizeValue(value: string): string {
	return value.trim();
}

function normalizeList(values: string[]): string[] {
	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const value of values) {
		const normalized = normalizeValue(value);
		if (!normalized || seen.has(normalized)) {
			continue;
		}
		seen.add(normalized);
		deduped.push(normalized);
	}
	return deduped;
}

function normalizeModeCommandValue(value: string): string {
	const normalized = normalizeValue(value);
	const lower = normalized.toLowerCase();
	// `auto` now names the Approve For Me posture, so it must survive this
	// normalization — mapping it to `edit` here is what the pre-mode-toggle
	// CLI did, and it would silently turn "Approve For Me" back into a plain
	// Ask Permission selection.
	if (lower === AUTO_MODE_SELECTION) {
		return AUTO_MODE_SELECTION;
	}
	if (lower === 'default') {
		return DEFAULT_RUNTIME_MODE_ID;
	}
	return normalized;
}

export function parseSlashCommand(input: string): SlashCommand | null {
	const trimmed = input.trim();
	if (!trimmed.startsWith('/')) {
		return null;
	}

	const parts = trimmed.slice(1).split(/\s+/).filter(Boolean);
	const [command = '', ...args] = parts;

	switch (command.toLowerCase()) {
		case 'help':
			return { kind: 'help' };
		case 'cancel':
			return { kind: 'cancel' };
		case 'compact':
			// Summarise the conversation to reclaim context. Needs no argument:
			// the runtime decides whether there is anything worth compacting.
			return args.length === 0
				? { kind: 'compact' }
				: { kind: 'invalid', message: 'Usage: /compact' };
		case 'status':
			return { kind: 'status' };
		case 'login':
			return { kind: 'login' };
		case 'logout':
			return { kind: 'logout' };
		case 'approve':
			if (args.length === 0) {
				return { kind: 'approve', persist: false };
			}
			if (args.length === 1 && ['always', 'persist', 'workspace'].includes((args[0] ?? '').toLowerCase())) {
				return { kind: 'approve', persist: true };
			}
			return { kind: 'invalid', message: 'Usage: /approve [workspace]' };
		case 'deny':
			return args.length === 0
				? { kind: 'deny' }
				: { kind: 'invalid', message: 'Usage: /deny' };
		case 'answer': {
			const raw = args.join(' ').trim();
			if (!raw) {
				return { kind: 'invalid', message: 'Usage: /answer <answer>[ | next answer]' };
			}
			return {
				kind: 'answer',
				answers: raw.split(/\s+\|\s+/).map((value) => value.trim()).filter(Boolean),
			};
		}
		case 'accept':
			return {
				kind: 'elicitation',
				action: 'accept',
				contentJson: args.join(' ').trim() || null,
			};
		case 'decline':
			return args.length === 0
				? { kind: 'elicitation', action: 'decline', contentJson: null }
				: { kind: 'invalid', message: 'Usage: /decline' };
		case 'cancel-request':
			return args.length === 0
				? { kind: 'elicitation', action: 'cancel', contentJson: null }
				: { kind: 'invalid', message: 'Usage: /cancel-request' };
		case 'chats':
			return { kind: 'chatList', query: args.join(' ').trim() || null };
		case 'open':
			if (args.length === 1) {
				return { kind: 'chatOpen', chatId: normalizeValue(args[0] ?? '') };
			}
			return { kind: 'invalid', message: 'Usage: /open <chat_id>' };
		case 'new':
			return args.length === 0
				? { kind: 'chatNew' }
				: { kind: 'invalid', message: 'Usage: /new' };
		case 'rename': {
			const title = args.join(' ').trim();
			return title
				? { kind: 'chatRename', title }
				: { kind: 'invalid', message: 'Usage: /rename <title>' };
		}
		case 'pin':
			return args.length === 0
				? { kind: 'chatPin', pinned: true }
				: { kind: 'invalid', message: 'Usage: /pin' };
		case 'unpin':
			return args.length === 0
				? { kind: 'chatPin', pinned: false }
				: { kind: 'invalid', message: 'Usage: /unpin' };
		case 'archive':
			return args.length === 0
				? { kind: 'chatArchive' }
				: { kind: 'invalid', message: 'Usage: /archive' };
		case 'fork':
			if (args.length === 1) {
				return { kind: 'chatFork', messageId: normalizeValue(args[0] ?? '') };
			}
			return { kind: 'invalid', message: 'Usage: /fork <message_id>' };
		case 'variants':
			if (args.length === 1) {
				return { kind: 'chatVariants', messageId: normalizeValue(args[0] ?? '') };
			}
			return { kind: 'invalid', message: 'Usage: /variants <message_id>' };
		case 'variant':
			if (args.length === 1) {
				return { kind: 'chatSelectVariant', messageId: normalizeValue(args[0] ?? '') };
			}
			return { kind: 'invalid', message: 'Usage: /variant <message_id>' };
		case 'retry':
			if (args.length === 0) {
				return { kind: 'chatRetry', messageId: null };
			}
			if (args.length === 1) {
				const messageId = normalizeValue(args[0] ?? '');
				return { kind: 'chatRetry', messageId: messageId.toLowerCase() === 'last' ? null : messageId };
			}
			return { kind: 'invalid', message: 'Usage: /retry [message_id|last]' };
		case 'edit-message': {
			if (args.length === 0) {
				return { kind: 'invalid', message: 'Usage: /edit-message [message_id|last --] <content>' };
			}
			const separatorIndex = args.indexOf('--');
			if (separatorIndex >= 0) {
				const messageTokens = args.slice(0, separatorIndex);
				const content = args.slice(separatorIndex + 1).join(' ').trim();
				if (messageTokens.length > 1 || !content) {
					return { kind: 'invalid', message: 'Usage: /edit-message [message_id|last --] <content>' };
				}
				const rawMessageId = normalizeValue(messageTokens[0] ?? '');
				return {
					kind: 'chatEdit',
					messageId: rawMessageId && rawMessageId.toLowerCase() !== 'last' ? rawMessageId : null,
					content,
				};
			}
			const content = args.join(' ').trim();
			return content
				? { kind: 'chatEdit', messageId: null, content }
				: { kind: 'invalid', message: 'Usage: /edit-message [message_id|last --] <content>' };
		}
		case 'mode':
			if (args.length === 0) {
				return { kind: 'mode', mode: null };
			}
			if (args.length === 1) {
				return { kind: 'mode', mode: normalizeModeCommandValue(args[0] ?? '') };
			}
			return { kind: 'invalid', message: 'Usage: /mode [name|default]' };
		case 'model':
			if (args.length === 0) {
				return { kind: 'model', llmId: null };
			}
			if (args.length === 1) {
				// No `default` alias: it used to map to null, which the UI reads as
				// "list the models" — so the option could only re-print the list.
				// A model is selected by its real id.
				return { kind: 'model', llmId: normalizeValue(args[0] ?? '') };
			}
			return { kind: 'invalid', message: 'Usage: /model [id]' };
		case 'tool':
			if (args.length === 0) {
				return { kind: 'tool', serverId: null };
			}
			if (args.length === 1) {
				return { kind: 'tool', serverId: normalizeValue(args[0] ?? '') };
			}
			return { kind: 'invalid', message: 'Usage: /tool [server_id]' };
		default:
			return { kind: 'invalid', message: `Unknown command: /${command}` };
	}
}

export function buildModeChangePreferences(
	current: ComposerPreferences,
	modeName: string,
): ComposerPreferences {
	// `auto` is the picker's label for (edit + auto_mode). Routing it here keeps
	// every mode change going through one path, so switching to Plan/Bypass
	// always clears auto_mode instead of leaving it armed behind a new label.
	return buildModeSelectionPreferences(current, normalizeModeCommandValue(modeName));
}

export function buildLlmPreferences(
	current: ComposerPreferences,
	llmId: string | null,
): ComposerPreferences {
	return buildLlmComposerPreferences(current, llmId ? normalizeValue(llmId) : null);
}

/**
 * Whether auto mode (approve-for-me) starts on. On by default: a CLI run has
 * no other way to enable it, and the runtime's safety floor still forces a
 * human decision for destructive or exfiltrating commands. CAIRNLY_AUTO_MODE=0
 * (or off/false/no) turns it off; an unrecognized value keeps the default
 * rather than silently narrowing the user's expectation.
 */
export function defaultAutoMode(env: Record<string, string | undefined> = process.env): boolean {
	const raw = (env.CAIRNLY_AUTO_MODE ?? '').trim().toLowerCase();
	if (!raw) return true;
	if (['0', 'false', 'no', 'off', 'disable', 'disabled'].includes(raw)) return false;
	return true;
}

/** New sessions start from these; auto mode follows {@link defaultAutoMode}. */
export function buildDefaultComposerPreferences(
	env: Record<string, string | undefined> = process.env,
): ComposerPreferences {
	return {
		mode: null,
		llm_id: null,
		extra_tool_server_ids: [],
		disabled_mcp_server_ids: [],
		auto_mode: defaultAutoMode(env),
	};
}

/**
 * The approval posture is **one choice**, not a mode plus a separate switch.
 *
 * "Approve for me" is not a harness mode the runtime knows: on the wire it is
 * `mode: 'edit'` plus `auto_mode: true` (see `ComposerPreferences`'
 * validator, and the desktop picker's `composerModeFromDefault`). Presenting
 * it as a mode keeps the terminal honest about what the user picked — an
 * independent toggle would let "Ask Permission + auto" exist as a state
 * somebody has to interpret.
 */
export const AUTO_MODE_SELECTION = 'auto';

/** The mode value to display for a (mode, auto_mode) pair. */
export function modeSelectionFor(preferences: ComposerPreferences): string | null {
	const mode = preferences.mode ?? null;
	if (preferences.auto_mode === true && (mode === null || mode === 'edit')) {
		return AUTO_MODE_SELECTION;
	}
	return mode;
}

/**
 * Apply a mode choice, translating the pseudo-mode `auto` into the
 * `(edit, auto_mode: true)` pair the runtime validates. Every other mode
 * clears `auto_mode`, so switching to Plan or Bypass never leaves a stale
 * auto posture armed behind a different label.
 *
 * A posture change is not a model change: `llm_id`, tools and thinking level
 * carry over, matching the desktop picker's `handleModeChange`. Clearing them
 * (as `resetComposerPreferencesForMode` does) silently drops the selected
 * model — the CLI then reports "Default" and loses the context-window
 * denominator the user was watching.
 */
export function buildModeSelectionPreferences(
	current: ComposerPreferences,
	selection: string | null,
): ComposerPreferences {
	if (selection === AUTO_MODE_SELECTION) {
		return buildNextComposerPreferences(current, { mode: 'edit', auto_mode: true });
	}
	return buildNextComposerPreferences(current, {
		mode: normalizeRuntimeModeId(selection),
		auto_mode: false,
	});
}

/**
 * The label for a (mode, auto_mode) pair in the status line.
 *
 * The pair is what is stored, but the user picked one thing from the picker,
 * so Approve For Me must read as itself rather than as its underlying
 * `edit` mode.
 */
export function modeSelectionLabel(
	preferences: Pick<ComposerPreferences, 'mode' | 'auto_mode'>,
	fallbackLabel?: string | null,
): string {
	if (modeSelectionFor(preferences as ComposerPreferences) === AUTO_MODE_SELECTION) {
		return 'Approve For Me';
	}
	return labelForRuntimeMode(preferences.mode ?? null, fallbackLabel);
}

/**
 * Live feedback while a manual compaction runs.
 *
 * The request can wait on a model for up to the runtime's 300s ceiling, so a
 * static "compacting" line is indistinguishable from a hang. Seconds are
 * floored, not rounded: a counter that jumps 0→2 skips the evidence a tick
 * ever happened.
 */
export function compactProgressNotice(elapsedMs: number): string {
	return `Compacting conversation… ${String(Math.max(0, Math.floor(elapsedMs / 1000)))}s`;
}

/** The result line, carrying the elapsed time so slow compactions are legible. */
export function compactDoneNotice(
	status: 'completed' | 'skipped',
	elapsedMs: number,
): string {
	const seconds = String(Math.max(0, Math.floor(elapsedMs / 1000)));
	return status === 'skipped'
		? `Nothing to compact yet (${seconds}s).`
		: `Conversation compacted in ${seconds}s.`;
}

export function buildToolPreferences(
	current: ComposerPreferences,
	serverIds: string[],
): ComposerPreferences {
	return buildExtraToolComposerPreferences(current, normalizeList(serverIds));
}

export function getOverrideBlockReason(
	current: ComposerPreferences,
	overridesEnabled: boolean,
): string | null {
	return getComposerOverrideBlockReason(current, overridesEnabled);
}


export function helpLines(): string[] {
	return [
		'/help              Show available commands',
		'/status            Show current config',
		'/mode [name|default]  List or set the mode',
		'/model [id]        List or set the LLM',
		'/tool [server_id]  List or toggle a tool',
		'/approve [workspace]  Approve pending runtime tool calls',
		'/deny              Deny pending runtime tool calls',
		'/answer <text>     Answer a pending runtime question',
		'/accept [json]     Accept a pending runtime request',
		'/decline           Decline a pending runtime request',
		'/cancel-request    Cancel a pending runtime request',
		'/chats [query]     List workspace chats',
		'/open <chat_id>    Open a chat',
		'/new               Create a chat',
		'/rename <title>    Rename current chat',
		'/pin | /unpin      Pin or unpin current chat',
		'/archive           Archive current chat',
		'/fork <message_id> Fork from a message',
		'/variants <message_id>  List message variants',
		'/variant <message_id>   Switch to a variant',
		'/retry [message_id]     Retry latest or selected message',
		'/edit-message [id --] <text>  Edit and resend a user message',
		'/cancel            Cancel active stream',
		'/compact           Summarise the chat to free context',
		'/login             Sign in',
		'/logout            Sign out',
	];
}
