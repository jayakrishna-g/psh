import { readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import type { SkillInfo, StoreLlm, StoreMcpServer } from './types.js';
import {
	buildRuntimeSkillSlashSuggestions,
} from 'cairnly-runtime-bindings/composer-suggestions';
import { builtInRuntimeModeOptions } from 'cairnly-runtime-bindings/composer-modes';
import { AUTO_MODE_SELECTION } from './commands.js';

export type PromptSuggestion = {
	label: string;
	value: string;
	description?: string;
	keepOpen?: boolean;
	kind?: 'command' | 'mode' | 'model' | 'tool' | 'skill' | 'file';
	scope?: SkillInfo['scope'];
	replaceRange?: {
		start: number;
		end: number;
	};
	insertSuffix?: string;
};

type SuggestionContext = {
	input: string;
	llms: StoreLlm[];
	mcpServers: StoreMcpServer[];
	installedSkills?: SkillInfo[];
	workspaceRoot?: string | null;
	fileCandidates?: WorkspaceFileCandidate[];
	fileSuggestionLimit?: number;
};

export type WorkspaceFileCandidate = {
	path: string;
	kind: 'file' | 'directory';
};

export type FileAttachmentQuery = {
	start: number;
	end: number;
	query: string;
};

const IGNORED_DIRECTORY_NAMES = new Set([
	'.git',
	'.hg',
	'.svn',
	'.next',
	'.turbo',
	'.venv',
	'__pycache__',
	'build',
	'coverage',
	'dist',
	'node_modules',
	'out',
	'target',
]);

const ROOT_COMMANDS: PromptSuggestion[] = [
	{ label: '/help', value: '/help', description: 'Show available commands', kind: 'command' },
	{ label: '/status', value: '/status', description: 'Show current config', kind: 'command' },
	{ label: '/mode', value: '/mode ', description: 'List or set the mode', keepOpen: true, kind: 'command' },
	{ label: '/model', value: '/model ', description: 'List or set the LLM', keepOpen: true, kind: 'command' },
	{ label: '/tool', value: '/tool ', description: 'List or toggle a tool', keepOpen: true, kind: 'command' },
	{ label: '/approve', value: '/approve', description: 'Approve pending runtime tool calls', kind: 'command' },
	{ label: '/deny', value: '/deny', description: 'Deny pending runtime tool calls', kind: 'command' },
	{ label: '/answer', value: '/answer ', description: 'Answer a pending runtime question', keepOpen: true, kind: 'command' },
	{ label: '/accept', value: '/accept ', description: 'Accept a pending runtime request', keepOpen: true, kind: 'command' },
	{ label: '/decline', value: '/decline', description: 'Decline a pending runtime request', kind: 'command' },
	{ label: '/cancel-request', value: '/cancel-request', description: 'Cancel a pending runtime request', kind: 'command' },
	{ label: '/chats', value: '/chats ', description: 'List workspace chats', keepOpen: true, kind: 'command' },
	{ label: '/open', value: '/open ', description: 'Open a chat by id', keepOpen: true, kind: 'command' },
	{ label: '/new', value: '/new', description: 'Create a chat', kind: 'command' },
	{ label: '/rename', value: '/rename ', description: 'Rename current chat', keepOpen: true, kind: 'command' },
	{ label: '/pin', value: '/pin', description: 'Pin current chat', kind: 'command' },
	{ label: '/unpin', value: '/unpin', description: 'Unpin current chat', kind: 'command' },
	{ label: '/archive', value: '/archive', description: 'Archive current chat', kind: 'command' },
	{ label: '/fork', value: '/fork ', description: 'Fork from a message id', keepOpen: true, kind: 'command' },
	{ label: '/variants', value: '/variants ', description: 'List variants for a message id', keepOpen: true, kind: 'command' },
	{ label: '/variant', value: '/variant ', description: 'Switch to a message variant', keepOpen: true, kind: 'command' },
	{ label: '/retry', value: '/retry', description: 'Retry the latest response', kind: 'command' },
	{ label: '/edit-message', value: '/edit-message ', description: 'Edit and resend a user message', keepOpen: true, kind: 'command' },
	{ label: '/cancel', value: '/cancel', description: 'Cancel active stream', kind: 'command' },
	{ label: '/compact', value: '/compact', description: 'Summarise the chat to free context', kind: 'command' },
	{ label: '/login', value: '/login', description: 'Sign in', kind: 'command' },
	{ label: '/logout', value: '/logout', description: 'Sign out', kind: 'command' },
];

function filterSuggestions(
	suggestions: PromptSuggestion[],
	query: string,
): PromptSuggestion[] {
	const normalized = query.trim().toLowerCase();
	if (!normalized) {
		return suggestions;
	}
	return suggestions.filter(
		(s) =>
			s.label.toLowerCase().includes(normalized) ||
			s.value.toLowerCase().includes(normalized),
	);
}

function normalizeCandidatePath(value: string): string {
	return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isIgnoredDirectory(name: string): boolean {
	return IGNORED_DIRECTORY_NAMES.has(name);
}

function fileSuggestionScore(candidate: WorkspaceFileCandidate, query: string): number | null {
	const normalizedQuery = normalizeCandidatePath(query).toLowerCase();
	const candidatePath = normalizeCandidatePath(candidate.path);
	const lowerPath = candidatePath.toLowerCase();
	const lowerName = basename(candidatePath).toLowerCase();

	if (!normalizedQuery) {
		return candidate.kind === 'directory' ? 1 : 2;
	}
	if (lowerPath === normalizedQuery || lowerName === normalizedQuery) {
		return 0;
	}
	if (lowerPath.startsWith(normalizedQuery)) {
		return 1;
	}
	if (lowerName.startsWith(normalizedQuery)) {
		return 2;
	}
	if (lowerPath.includes(normalizedQuery)) {
		return 3;
	}
	return null;
}

export function findTrailingFileAttachment(input: string): FileAttachmentQuery | null {
	const match = /(?:^|\s)@([^\s@]*)$/.exec(input);
	if (!match || match.index == null) {
		return null;
	}
	const start = match.index + match[0].lastIndexOf('@');
	return {
		start,
		end: input.length,
		query: match[1] ?? '',
	};
}

export function discoverWorkspaceFileCandidates({
	workspaceRoot,
	query,
	limit = 80,
	maxEntries = 2500,
}: {
	workspaceRoot?: string | null;
	query: string;
	limit?: number;
	maxEntries?: number;
}): WorkspaceFileCandidate[] {
	if (!workspaceRoot) {
		return [];
	}

	const root = resolve(workspaceRoot);
	const normalizedQuery = normalizeCandidatePath(query);
	const shouldRecurse = normalizedQuery.length > 0;
	const maxDepth = normalizedQuery.includes('/') ? 8 : 5;
	const candidates: WorkspaceFileCandidate[] = [];
	const queue: Array<{ absolutePath: string; relativePath: string; depth: number }> = [
		{ absolutePath: root, relativePath: '', depth: 0 },
	];
	let visitedEntries = 0;

	while (queue.length > 0 && visitedEntries < maxEntries && candidates.length < limit) {
		const current = queue.shift();
		if (!current) {
			break;
		}

		let entries;
		try {
			entries = readdirSync(current.absolutePath, { withFileTypes: true });
		} catch {
			continue;
		}

		entries.sort((a, b) => {
			if (a.isDirectory() !== b.isDirectory()) {
				return a.isDirectory() ? -1 : 1;
			}
			return a.name.localeCompare(b.name);
		});

		for (const entry of entries) {
			visitedEntries += 1;
			if (visitedEntries > maxEntries || candidates.length >= limit) {
				break;
			}
			if (entry.name === '.DS_Store') {
				continue;
			}
			if (entry.isDirectory() && isIgnoredDirectory(entry.name)) {
				continue;
			}

			const relativePath = normalizeCandidatePath(
				current.relativePath ? `${current.relativePath}/${entry.name}` : entry.name,
			);
			const absolutePath = join(current.absolutePath, entry.name);
			const kind = entry.isDirectory() ? 'directory' : 'file';
			const score = fileSuggestionScore({ path: relativePath, kind }, normalizedQuery);
			if (score !== null) {
				candidates.push({ path: relativePath, kind });
			}

			if (
				entry.isDirectory() &&
				shouldRecurse &&
				current.depth < maxDepth
			) {
				queue.push({
					absolutePath,
					relativePath,
					depth: current.depth + 1,
				});
			}
		}
	}

	return candidates;
}

export function buildFileAttachmentSuggestions({
	input,
	fileCandidates,
	limit = 50,
}: {
	input: string;
	fileCandidates: WorkspaceFileCandidate[];
	limit?: number;
}): PromptSuggestion[] {
	const attachment = findTrailingFileAttachment(input);
	if (!attachment) {
		return [];
	}
	const normalizedQuery = normalizeCandidatePath(attachment.query);
	return fileCandidates
		.map((candidate) => ({
			candidate: {
				...candidate,
				path: normalizeCandidatePath(candidate.path),
			},
			score: fileSuggestionScore(candidate, normalizedQuery),
		}))
		.filter((item): item is { candidate: WorkspaceFileCandidate; score: number } => item.score !== null)
		.sort((a, b) => {
			if (a.score !== b.score) {
				return a.score - b.score;
			}
			if (a.candidate.kind !== b.candidate.kind) {
				return a.candidate.kind === 'directory' ? -1 : 1;
			}
			return a.candidate.path.localeCompare(b.candidate.path);
		})
		.slice(0, limit)
		.map(({ candidate }) => ({
			label: `@${candidate.path}`,
			value: `@${candidate.path}`,
			description: candidate.kind === 'directory' ? 'Directory' : 'File',
			kind: 'file',
			replaceRange: {
				start: attachment.start,
				end: attachment.end,
			},
			insertSuffix: ' ',
		}));
}

export function applyPromptSuggestion(input: string, suggestion: PromptSuggestion): string {
	if (suggestion.replaceRange) {
		return [
			input.slice(0, suggestion.replaceRange.start),
			suggestion.value,
			suggestion.insertSuffix ?? '',
			input.slice(suggestion.replaceRange.end),
		].join('');
	}
	return suggestion.value;
}

export function buildPromptSuggestions({
	input,
	llms,
	mcpServers,
	installedSkills = [],
	workspaceRoot = null,
	fileCandidates,
	fileSuggestionLimit = 50,
}: SuggestionContext): PromptSuggestion[] {
	const attachment = findTrailingFileAttachment(input);
	if (attachment) {
		const candidates = fileCandidates ?? discoverWorkspaceFileCandidates({
			workspaceRoot,
			query: attachment.query,
			limit: Math.max(fileSuggestionLimit, 80),
		});
		return buildFileAttachmentSuggestions({
			input,
			fileCandidates: candidates,
			limit: fileSuggestionLimit,
		});
	}

	if (!input.startsWith('/')) {
		return [];
	}

	if (
		input === '/mode' ||
		input.startsWith('/mode ')
	) {
		const query = input.slice('/mode'.length);
		return filterSuggestions(
			[
				...builtInRuntimeModeOptions().map((mode) => ({
					label: mode.id,
					value: `/mode ${mode.id}`,
					description: mode.label,
					kind: 'mode' as const,
				})),
				{
					label: AUTO_MODE_SELECTION,
					value: `/mode ${AUTO_MODE_SELECTION}`,
					description: 'Approve For Me',
					kind: 'mode' as const,
				},
				// Harness postures only. Two other axes look like modes but are
				// not: `models` is the LLM catalog (/model), and `agents` are
				// assistant presets. `resolve_mode` falls back to `edit` for any
				// value it does not recognise, so offering either here produced
				// a selection that changed nothing while the UI showed it as
				// chosen.
			],
			query,
		);
	}

	if (input === '/model' || input.startsWith('/model ')) {
		const query = input.slice('/model'.length);
		return filterSuggestions(
			[
				...llms.map((l) => ({
					label: l.llm_id,
					value: `/model ${l.llm_id}`,
					description: l.display_name || l.model_name || l.llm_id,
					kind: 'model' as const,
				})),
			],
			query,
		);
	}

	if (input === '/tool' || input.startsWith('/tool ')) {
		const query = input.slice('/tool'.length);
		if (mcpServers.length === 0) {
			return [{ label: 'No extra tool servers available', value: '/tool ', description: 'No MCP servers configured', kind: 'tool' }];
		}
		return filterSuggestions(
			mcpServers.map((s) => ({
				label: s.server_id,
				value: `/tool ${s.server_id}`,
				description: s.display_name || s.server_id,
				kind: 'tool' as const,
			})),
			query,
		);
	}

	return [
		...filterSuggestions(ROOT_COMMANDS, input.slice(1)),
		...buildRuntimeSkillSlashSuggestions(input, installedSkills),
	];
}
