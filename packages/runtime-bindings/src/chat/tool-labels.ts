/**
 * Friendly action phrases for common tool calls.
 *
 * Conversation UI is much easier to scan when a `read_file` panel says
 * "Reading file …" / "Read file …" instead of the bare tool name. This
 * module renders that mapping. It is intentionally additive — unknown tool
 * names fall back to the raw `name` so power users still see exactly what
 * the agent invoked.
 *
 * All user-visible strings live in ``tool-labels.strings.ts`` and are
 * resolved through ``t()`` — adding a new locale is a drop-in there.
 */
import {
	BROWSER_ACTION_WORDS,
	DEFAULT_TOOL_LABEL_LOCALE,
	TOOL_LABEL_STRINGS,
	type ToolLabelLocale,
	type ToolLabelStringKey,
} from './tool-labels.strings.js';


export type ToolCallState = 'started' | 'running' | 'completed' | 'error' | 'aborted';

/** Locales the label module ships. Callers pass the app's UI language. */
export type { ToolLabelLocale };

/**
 * Map a BCP-47 language tag (i18next `resolvedLanguage`, `navigator.language`,
 * `vscode.env.language`, …) to the nearest label locale. Lives here so every
 * client resolves the app language the same way instead of each re-deriving it.
 */
export function resolveToolLabelLocale(tag: string | null | undefined): ToolLabelLocale {
	return tag?.toLowerCase().startsWith('zh') ? 'zh-CN' : DEFAULT_TOOL_LABEL_LOCALE;
}

/**
 * Own-property lookup for tables keyed by tool-derived tokens. A plain
 * `table[key]` reaches Object.prototype, so a tool or domain named
 * `constructor` would surface a function instead of missing.
 */
function own<T>(table: Record<string, T>, key: string): T | undefined {
	return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

export type FormattedToolLabel = {
	/** Human-readable verb phrase (e.g. "Reading file"). */
	verb: string;
	/**
	 * Optional inline argument fragment (e.g. the file path or glob
	 * pattern). Rendered in monospace next to the verb.
	 */
	arg?: string | null;
	/** True if this tool was matched by name; false if we fell back. */
	matched: boolean;
	/**
	 * Localised "Stopped" tag when the call was aborted mid-turn, else absent.
	 * An aborted call never ran to completion, so its verb stays in the
	 * present ("Writing src/app.ts") and renderers append this tag — the past
	 * tense would claim work ("Wrote src/app.ts") that never happened.
	 */
	stopped?: string;
};

type Tense = 'present' | 'past';

type ToolMatcher = {
	/** Exact / suffix tool names this matcher applies to. */
	names: string[];
	/** Key prefix in the strings map — combined with `.present` / `.past`. */
	stringKey: string;
	/** Pull the most relevant arg from parsed args, in priority order. */
	argKeys: string[];
};

const MATCHERS: ToolMatcher[] = [
	{
		names: ['read', 'read_file'],
		stringKey: 'read_file',
		argKeys: ['path', 'file_path', 'file', 'filename'],
	},
	{
		names: ['write', 'write_file'],
		stringKey: 'write_file',
		argKeys: ['path', 'file_path', 'file', 'filename'],
	},
	{
		names: ['edit', 'edit_file', 'hashline_edit'],
		stringKey: 'edit_file',
		argKeys: ['path', 'file_path', 'file', 'filename'],
	},
	{
		names: ['ls'],
		stringKey: 'list_directory',
		argKeys: ['path', 'directory', 'dir'],
	},
	{
		names: ['glob'],
		stringKey: 'glob',
		argKeys: ['pattern', 'glob', 'query', 'path'],
	},
	{
		names: ['grep'],
		stringKey: 'grep',
		argKeys: ['pattern', 'query', 'q', 'regex', 'text'],
	},
	{
		names: ['execute'],
		stringKey: 'execute',
		argKeys: ['description', 'command', 'cmd', 'script'],
	},
	{
		names: ['run_in_background'],
		stringKey: 'run_in_background',
		argKeys: ['command', 'cmd', 'script'],
	},
	{
		names: ['read_output'],
		stringKey: 'read_output',
		argKeys: ['shell_id', 'id'],
	},
	{
		names: ['kill_shell'],
		stringKey: 'kill_shell',
		argKeys: ['shell_id', 'id'],
	},
	{
		names: ['list_shells'],
		stringKey: 'list_shells',
		argKeys: [],
	},
	{
		names: ['web_fetch'],
		stringKey: 'fetch',
		argKeys: ['url', 'href', 'endpoint'],
	},
	{
		names: ['web_search', 'duckduckgo_search'],
		stringKey: 'web_search',
		argKeys: ['query', 'q', 'search'],
	},
	{
		names: ['read_todos'],
		stringKey: 'read_todos',
		argKeys: [],
	},
	{
		names: ['write_todos'],
		stringKey: 'write_todos',
		argKeys: [],
	},
	{
		names: ['add_todo'],
		stringKey: 'add_todo',
		argKeys: ['content', 'active_form'],
	},
	{
		names: ['update_todo_status'],
		stringKey: 'update_todo_status',
		argKeys: ['todo_id', 'status'],
	},
	{
		names: ['remove_todo'],
		stringKey: 'remove_todo',
		argKeys: ['todo_id'],
	},
	{
		names: ['read_memory'],
		stringKey: 'read_memory',
		argKeys: [],
	},
	{
		names: ['list_memory'],
		stringKey: 'list_memory',
		argKeys: [],
	},
	{
		names: ['read_memory_entry'],
		stringKey: 'read_memory_entry',
		argKeys: ['name'],
	},
	{
		names: ['write_memory_entry'],
		stringKey: 'write_memory_entry',
		argKeys: ['name'],
	},
	{
		names: ['append_memory'],
		stringKey: 'append_memory',
		argKeys: [],
	},
	{
		names: ['forget_memory_entry'],
		stringKey: 'forget_memory_entry',
		argKeys: ['name'],
	},
	{
		names: ['read_active_plan'],
		stringKey: 'read_active_plan',
		argKeys: [],
	},
	{
		names: ['list_plans'],
		stringKey: 'list_plans',
		argKeys: [],
	},
	{
		names: ['write_plan'],
		stringKey: 'write_plan',
		argKeys: ['name'],
	},
	{
		names: ['edit_plan'],
		stringKey: 'edit_plan',
		argKeys: ['slug'],
	},
	{
		names: ['create_artifact'],
		stringKey: 'create_artifact',
		argKeys: ['title'],
	},
	{ names: ['list_artifacts'], stringKey: 'list_artifacts', argKeys: [] },
	{ names: ['view_artifact'], stringKey: 'view_artifact', argKeys: [] },
	{ names: ['rename_artifact'], stringKey: 'rename_artifact', argKeys: ['title'] },
	{ names: ['show_html'], stringKey: 'show_html', argKeys: ['title'] },
	{
		names: ['ask_user_question'],
		stringKey: 'ask_user_question',
		argKeys: [],
	},
	{
		// `task` is the name in chats from before the rename.
		names: ['subagent', 'task'],
		stringKey: 'task',
		argKeys: ['description', 'subagent_type'],
	},
	{
		names: ['search_memory'],
		stringKey: 'search_memory',
		argKeys: ['query', 'q'],
	},
	{ names: ['search_transcript'], stringKey: 'search_transcript', argKeys: ['query'] },
	{ names: ['read_transcript'], stringKey: 'read_transcript', argKeys: [] },
	{ names: ['list_skills'], stringKey: 'list_skills', argKeys: [] },
	{ names: ['load_skill'], stringKey: 'load_skill', argKeys: ['skill_name', 'name'] },
	{
		names: ['read_skill_resource'],
		stringKey: 'read_skill_resource',
		argKeys: ['resource_name', 'skill_name'],
	},
	{
		names: ['run_skill_script'],
		stringKey: 'run_skill_script',
		argKeys: ['script_name', 'skill_name'],
	},
	{ names: ['current_time'], stringKey: 'current_time', argKeys: [] },
	{ names: ['check_subagent', 'check_task'], stringKey: 'check_task', argKeys: ['task_id'] },
	{ names: ['answer_subagent'], stringKey: 'answer_subagent', argKeys: ['task_id'] },
	{ names: ['list_active_tasks'], stringKey: 'list_active_tasks', argKeys: [] },
	{ names: ['wait_tasks'], stringKey: 'wait_tasks', argKeys: ['task_ids'] },
	{
		// Both cancellation flavours read the same to the user; cooperative vs
		// immediate is visible in the expanded args, not worth a separate row.
		names: ['stop_subagent', 'soft_cancel_task', 'hard_cancel_task'],
		stringKey: 'cancel_task',
		argKeys: ['task_id'],
	},
	{ names: ['desktop_ping'], stringKey: 'desktop_ping', argKeys: [] },
	{ names: ['desktop_echo'], stringKey: 'desktop_echo', argKeys: ['message'] },
	{ names: ['desktop_sleep'], stringKey: 'desktop_sleep', argKeys: [] },
];

/**
 * Strip an MCP server alias prefix (e.g. `filesystem:read_file` →
 * `read_file`). Different MCP servers expose the same primitives under
 * their own namespaces; the verb is what matters for display.
 */
function stripServerPrefix(name: string): string {
	const idx = name.lastIndexOf(':');
	return idx >= 0 ? name.slice(idx + 1) : name;
}

// O(1) lookup: the matcher list is static, so index it once at module init
// instead of re-lowercasing ~45 candidate names on every streaming re-render.
const MATCHERS_BY_NAME = new Map<string, ToolMatcher>();
for (const m of MATCHERS) {
	for (const candidate of m.names) MATCHERS_BY_NAME.set(candidate.toLowerCase(), m);
}

/** `stripped` is the server-prefix-free, lowercased tool name. */
function findMatcher(stripped: string): ToolMatcher | null {
	return MATCHERS_BY_NAME.get(stripped) ?? null;
}

function pickArgHint(parsed: Record<string, unknown> | null, keys: string[]): string | null {
	if (!parsed) return null;
	for (const key of keys) {
		const value = parsed[key];
		if (typeof value === 'string' && value.trim().length > 0) {
			return value;
		}
		if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
			return value.join(', ');
		}
	}
	return null;
}

/**
 * Pull a string-valued field out of a *raw* args string even when the
 * surrounding JSON is incomplete. Tool-call args stream in as deltas
 * (`tool_call_args_delta`), so for a tool with a large body (write_file /
 * edit_file `content`) the JSON can't be parsed for most of the call — but the
 * leading `"path": "…"` pair has already fully arrived. Matches the first
 * complete `"key": "value"` and JSON-unescapes the value.
 */
// Compiled-regex caches. Keys come from the static matcher tables, so both
// caches are small and bounded — and the label path runs on every streaming
// args delta, where per-call `new RegExp` is measurable garbage.
const COMPLETE_FIELD_RES = new Map<string, RegExp>();
function completeFieldRe(key: string): RegExp {
	let re = COMPLETE_FIELD_RES.get(key);
	if (!re) {
		re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
		COMPLETE_FIELD_RES.set(key, re);
	}
	return re;
}

const FIELD_START_RES = new Map<string, RegExp>();
function fieldStartRe(key: string): RegExp {
	let re = FIELD_START_RES.get(key);
	if (!re) {
		re = new RegExp(`"${key}"\\s*:\\s*"`);
		FIELD_START_RES.set(key, re);
	}
	return re;
}

function extractStringFieldFromPartial(raw: string, keys: string[]): string | null {
	for (const key of keys) {
		const match = completeFieldRe(key).exec(raw);
		if (!match) continue;
		try {
			const value = JSON.parse(`"${match[1]}"`);
			if (typeof value === 'string' && value.trim().length > 0) return value;
		} catch {
			if (match[1].trim().length > 0) return match[1];
		}
	}
	return null;
}

function tryParse(args: string | Record<string, unknown> | null | undefined): Record<string, unknown> | null {
	if (args == null) return null;
	if (typeof args === 'object') return args as Record<string, unknown>;
	if (!args) return null;
	// Args stream in as deltas, so this is called with a growing prefix of the
	// final JSON dozens of times per call. Only an object can be accepted below,
	// and a complete object must end in `}` — skip the (throwing) parse until then.
	if (!args.trimEnd().endsWith('}')) return null;
	try {
		const parsed = JSON.parse(args);
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		/* ignore malformed / partial-stream JSON */
	}
	return null;
}

function shorten(value: string, max = 80): string {
	if (value.length <= max) return value;
	let head = value.slice(0, max - 1);
	// Never cut a surrogate pair in half — a trailing lone high surrogate
	// renders as � when an emoji straddles the truncation boundary.
	if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
	return `${head}…`;
}

/**
 * The `browser_*` family arrives bare (the desktop MCP toolset is registered
 * with `tool_prefix=""`), so the prefix alone identifies it. One matcher covers
 * the whole surface; the action word table lives in the strings module.
 */
const BROWSER_TOOL_PREFIX_RE = /^browser_+(.+)$/;

/**
 * The argument a reader actually recognises for each browser action. Deliberately
 * excludes `browserId` and `ref` — opaque ids that say nothing about what the
 * agent is doing, and pure noise in a transcript.
 */
const BROWSER_ACTION_ARG_KEYS: Record<string, string[]> = {
	navigate: ['url'],
	open_tab: ['url'],
	type: ['text'],
	wait_for: ['text'],
	find: ['text'],
	query: ['selector'],
	press_key: ['key'],
	select_option: ['values'],
	handle_dialog: ['promptText'],
	console_messages: ['level'],
	snapshot: ['filterRole'],
};

/**
 * Read a string field's value out of a raw args buffer even when its closing
 * quote has not arrived yet, JSON-unescaping what is there. Complements
 * ``extractStringFieldFromPartial``, which needs the value to be complete.
 */
function extractUnterminatedStringField(raw: string, keys: string[]): string | null {
	for (const key of keys) {
		const value = extractStreamingValue(raw, key);
		if (value == null || value.trim().length === 0) continue;
		try {
			const parsed = JSON.parse(`"${value}"`);
			if (typeof parsed === 'string' && parsed.trim().length > 0) return parsed;
		} catch {
			return value;
		}
	}
	return null;
}

/**
 * Build the label for a `browser_*` call. Only actions in the word table are
 * claimed: any MCP server can expose a `browser_*` tool (`browser_use`,
 * `browser_emulate_media`, …), and mislabelling a foreign tool "Used browser"
 * hides what the agent actually invoked — the raw-name fallback is the honest
 * treatment for names we don't know. A new desktop MCP action costs one table
 * row per locale.
 */
function formatBrowserLabel(
	strippedName: string,
	args: string,
	tense: Tense,
	locale: ToolLabelLocale,
): FormattedToolLabel | null {
	const match = BROWSER_TOOL_PREFIX_RE.exec(strippedName);
	if (!match) return null;
	const action = match[1];
	const words = BROWSER_ACTION_WORDS[locale] ?? BROWSER_ACTION_WORDS[DEFAULT_TOOL_LABEL_LOCALE];
	const entry = own(words, action);
	if (!entry) return null;

	// Most actions have no recognisable argument (click, scroll, screenshot…) —
	// skip the parse/scan chain entirely rather than parsing args to pick nothing.
	// `extractUnterminatedStringField` subsumes the complete-value extractor here
	// (single-key lists, same unescape semantics), so one streaming-aware scan
	// covers both the complete and the mid-stream case.
	const argKeys = own(BROWSER_ACTION_ARG_KEYS, action) ?? [];
	const hint = argKeys.length === 0
		? null
		: pickArgHint(tryParse(args), argKeys) ??
			(typeof args === 'string' ? extractUnterminatedStringField(args, argKeys) : null);

	return {
		verb: entry[tense],
		arg: hint ? shorten(hint) : null,
		matched: true,
	};
}

/**
 * Look up a translatable string. Falls back to the default locale, then to
 * the key itself if absolutely nothing matches — never throws.
 */
export function t(
	key: ToolLabelStringKey | string,
	locale: ToolLabelLocale = DEFAULT_TOOL_LABEL_LOCALE,
	vars?: Record<string, string>,
): string {
	const table =
		TOOL_LABEL_STRINGS[locale] ?? TOOL_LABEL_STRINGS[DEFAULT_TOOL_LABEL_LOCALE];
	const fallbackTable = TOOL_LABEL_STRINGS[DEFAULT_TOOL_LABEL_LOCALE];
	const template = (table as Record<string, string>)[key] ?? fallbackTable[key as ToolLabelStringKey] ?? key;
	if (!vars) return template;
	return template.replace(/\{(\w+)\}/g, (_, name: string) =>
		vars[name] != null ? vars[name] : `{${name}}`,
	);
}

/**
 * Build a friendly label for a tool call. Returns the raw tool name as
 * `verb` when no matcher applies, with `matched: false`.
 */
export function formatToolLabel(
	name: string,
	args: string,
	state: ToolCallState,
	locale: ToolLabelLocale = DEFAULT_TOOL_LABEL_LOCALE,
): FormattedToolLabel {
	// Past tense only for calls that finished (completed or failed). In-flight
	// and aborted calls read in the present — an aborted call describes what it
	// was doing and carries a Stopped tag instead of claiming completion.
	const aborted = state === 'aborted';
	const tense: Tense = state === 'completed' || state === 'error' ? 'past' : 'present';
	const label = buildToolLabel(name, args, tense, locale);
	return aborted ? { ...label, stopped: t('tool_call.stopped', locale) } : label;
}

function buildToolLabel(
	name: string,
	args: string,
	tense: Tense,
	locale: ToolLabelLocale,
): FormattedToolLabel {
	const stripped = stripServerPrefix(name).toLowerCase();

	// The `browser_*` family shares one prefix matcher rather than 23 entries.
	const browser = formatBrowserLabel(stripped, args, tense, locale);
	if (browser) return browser;

	const matcher = findMatcher(stripped);

	if (!matcher) {
		return { verb: name, arg: null, matched: false };
	}

	const parsed = tryParse(args);
	// Fall back to scanning the raw (possibly mid-stream) args string so a
	// large-bodied call still shows its path while its JSON is still arriving.
	const rawHint =
		pickArgHint(parsed, matcher.argKeys) ??
		(typeof args === 'string' ? extractStringFieldFromPartial(args, matcher.argKeys) : null);
	const hint = rawHint ? shorten(rawHint) : null;

	const key = `${matcher.stringKey}.${tense}`;

	return {
		verb: t(key, locale),
		arg: hint,
		matched: true,
	};
}


/** Lines added / removed by an edit-style tool call. */
export type ToolDiffStat = { added: number; removed: number };

const DIFF_TOOLS = new Set(['write', 'edit', 'write_file', 'edit_file', 'hashline_edit']);
// Candidate body fields, most-specific first. write_file → content;
// edit_file → new_string (str_replace) / new_content (hashline) vs old_string.
const DIFF_ADDED_KEYS = ['content', 'new_string', 'new_content', 'new_text', 'file_text'];
const DIFF_REMOVED_KEYS = ['old_string', 'old_content', 'old_text'];

/**
 * Read a string field's value out of a raw args buffer even when it is still
 * streaming (no closing quote yet). Returns the raw, still-JSON-escaped value.
 */
function extractStreamingValue(raw: string, key: string): string | null {
	const start = fieldStartRe(key).exec(raw);
	if (!start) return null;
	let out = '';
	for (let i = start.index + start[0].length; i < raw.length; i++) {
		const ch = raw[i];
		if (ch === '\\') {
			out += ch + (raw[i + 1] ?? '');
			i++;
			continue;
		}
		if (ch === '"') break;
		out += ch;
	}
	return out;
}

/**
 * Line count of the first present field, counting JSON `\n` escapes. Escapes
 * are consumed pairwise, so an escaped backslash followed by `n` (`\\n` — a
 * literal backslash-n in source, e.g. `split("\n")`) is not a newline.
 */
function streamedLineCount(raw: string, keys: string[]): number {
	for (const key of keys) {
		const value = extractStreamingValue(raw, key);
		if (value == null) continue;
		if (value.length === 0) return 0;
		const newlines = value.match(/\\./g)?.filter((escape) => escape === '\\n').length ?? 0;
		return newlines + 1;
	}
	return 0;
}

/**
 * Lines added / removed for an edit-style tool call. Computed from the (possibly
 * mid-stream) args so the counts grow live as the body streams in — a cheap
 * "this is really streaming" signal. Returns null for non-edit tools or when
 * nothing has streamed yet.
 */
export function formatToolDiffStat(name: string, args: string): ToolDiffStat | null {
	if (typeof args !== 'string' || args.length === 0) return null;
	if (!DIFF_TOOLS.has(stripServerPrefix(name).toLowerCase())) return null;
	const added = streamedLineCount(args, DIFF_ADDED_KEYS);
	const removed = streamedLineCount(args, DIFF_REMOVED_KEYS);
	if (added === 0 && removed === 0) return null;
	return { added, removed };
}

/**
 * Compact human-readable summary for an approval-sheet row. Reads the most
 * relevant arg (command, path, url) and produces an inline string like
 * ``$ git status`` or ``Edit src/foo.ts``. Returns ``null`` if no useful
 * summary is available — callers should fall back to a JSON preview.
 */
export type ApprovalSummaryArgs = string | Record<string, unknown> | null | undefined;

export function formatApprovalRowSummary(
	toolName: string,
	args: ApprovalSummaryArgs,
	locale: ToolLabelLocale = DEFAULT_TOOL_LABEL_LOCALE,
): { text: string; kind: 'command' | 'path' | 'url' | 'generic' } | null {
	const stripped = stripServerPrefix(toolName).toLowerCase();
	const parsed = tryParse(args);
	if (!parsed) return null;

	const command = pickArgHint(parsed, ['command', 'cmd', 'script']);
	const path = pickArgHint(parsed, ['path', 'file_path', 'file', 'filename']);
	const url = pickArgHint(parsed, ['url', 'href', 'endpoint']);

	if (stripped === 'execute' && command) {
		return { text: t('approval.execute.inline', locale, { command: shorten(command, 240) }), kind: 'command' };
	}
	if (stripped === 'run_in_background' && command) {
		return { text: t('approval.run_in_background.inline', locale, { command: shorten(command, 240) }), kind: 'command' };
	}
	if ((stripped === 'write' || stripped === 'write_file') && path) {
		return { text: t('approval.write_file.inline', locale, { path }), kind: 'path' };
	}
	if ((stripped === 'edit' || stripped === 'edit_file') && path) {
		return { text: t('approval.edit_file.inline', locale, { path }), kind: 'path' };
	}
	if ((stripped === 'read' || stripped === 'read_file') && path) {
		return { text: t('approval.read_file.inline', locale, { path }), kind: 'path' };
	}
	if (stripped === 'web_fetch' && url) {
		return { text: t('approval.fetch.inline', locale, { url }), kind: 'url' };
	}
	return null;
}
