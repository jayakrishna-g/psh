import test from 'node:test';
import assert from 'node:assert/strict';

import {
	applyPromptSuggestion,
	buildPromptSuggestions,
	findTrailingFileAttachment,
} from '../src/suggestions.js';

const LLMS = [
	{ llm_id: 'gpt-5.4', display_name: 'GPT-5.4' },
	{ llm_id: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini' },
];

const MCP_SERVERS = [
	{ server_id: 'docs', display_name: 'Docs' },
	{ server_id: 'browser', display_name: 'Browser' },
];

const SKILLS = [
	{
		name: 'writer',
		description: 'Draft project docs',
		source_path: '/repo/.cairnly/skills/writer',
		scope: 'workspace' as const,
	},
];

test('buildPromptSuggestions shows root slash commands when prompt starts with slash', () => {
	const suggestions = buildPromptSuggestions({
		input: '/',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});

	assert.ok(suggestions.some((suggestion) => suggestion.value === '/help'));
	assert.ok(suggestions.some((suggestion) => suggestion.value === '/status'));
	assert.ok(
		suggestions.some(
			(suggestion) => suggestion.value === '/mode ' && suggestion.keepOpen === true,
		),
	);
	assert.ok(
		suggestions.some(
			(suggestion) => suggestion.value === '/model ' && suggestion.keepOpen === true,
		),
	);
	assert.ok(
		suggestions.some(
			(suggestion) => suggestion.value === '/accept ' && suggestion.keepOpen === true,
		),
	);
	assert.ok(suggestions.some((suggestion) => suggestion.value === '/decline'));
	assert.ok(suggestions.some((suggestion) => suggestion.value === '/cancel-request'));
	assert.ok(suggestions.some((suggestion) => suggestion.value === '/retry'));
	assert.ok(
		suggestions.some(
			(suggestion) => suggestion.value === '/edit-message ' && suggestion.keepOpen === true,
		),
	);
	assert.equal(suggestions.some((suggestion) => suggestion.value === '/workspace'), false);
	assert.equal(suggestions.some((suggestion) => suggestion.value === '/skills'), false);
	assert.equal(suggestions.some((suggestion) => suggestion.value === '/mcp '), false);
});

test('every advertised command is also accepted by the slash parser', async () => {
	// A command that appears under `/` but has no parser branch is a dead end:
	// selecting it types text the CLI then rejects. The reverse is what bit us
	// with `/auto` — implemented and documented, but missing from the list, so
	// nobody could discover it.
	const { parseSlashCommand } = await import('../src/commands.js');
	const suggestions = buildPromptSuggestions({
		input: '/',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});

	const advertised = suggestions
		.filter((suggestion) => suggestion.kind === 'command')
		.map((suggestion) => suggestion.label);
	// The approval posture is a /mode value, not its own command.
	assert.equal(advertised.includes('/auto'), false, '/auto must not be advertised: it is a /mode value');

	for (const label of advertised) {
		const parsed = parseSlashCommand(label);
		// A command that requires an argument legitimately answers a bare
		// invocation with a usage message; that still proves a branch exists.
		assert.ok(
			parsed && (parsed.kind !== 'invalid' || /^Usage: /.test(parsed.message)),
			`advertised command ${label} has no parser branch (got: ${JSON.stringify(parsed)})`,
		);
	}
});

test('buildPromptSuggestions expands /mode and /model into selectable values', () => {
	const modeSuggestions = buildPromptSuggestions({
		input: '/mode ',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});
	// Agents are a separate axis: `resolve_mode` treats an unknown value as
	// `edit`, so listing them here offered selections that did nothing.
	assert.deepEqual(modeSuggestions.map((suggestion) => suggestion.value), [
		'/mode edit',
		'/mode plan',
		'/mode dangerous-edit',
		'/mode auto',
	]);
	assert.equal(
		modeSuggestions.find((suggestion) => suggestion.value === '/mode edit')?.description,
		'Ask Permission',
	);
	assert.equal(
		modeSuggestions.find((suggestion) => suggestion.value === '/mode auto')?.description,
		'Approve For Me',
	);
	const llmSuggestions = buildPromptSuggestions({
		input: '/model ',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});
	assert.deepEqual(llmSuggestions.map((suggestion) => suggestion.value), [
		'/model gpt-5.4',
		'/model gpt-5.4-mini',
	]);
});

test('buildPromptSuggestions expands /tool into MCP server values', () => {
	const suggestions = buildPromptSuggestions({
		input: '/tool ',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});

	assert.deepEqual(suggestions.map((suggestion) => suggestion.value), ['/tool docs', '/tool browser']);
});

test('buildPromptSuggestions omits removed runtime utility commands', () => {
	const suggestions = buildPromptSuggestions({
		input: '/mcp ',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});

	const catalogSuggestions = buildPromptSuggestions({
		input: '/catalog ',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});

	const installSuggestions = buildPromptSuggestions({
		input: '/install ',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});
	assert.deepEqual(suggestions, []);
	assert.deepEqual(catalogSuggestions, []);
	assert.deepEqual(installSuggestions, []);
});

test('buildPromptSuggestions exposes installed runtime skills as slash prompts', () => {
	const suggestions = buildPromptSuggestions({
		input: '/w',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
		installedSkills: SKILLS,
	});

	assert.deepEqual(
		suggestions.filter((suggestion) => suggestion.value === '/writer '),
		[
			{
				label: '/writer',
				value: '/writer ',
				description: '[workspace] Draft project docs',
				keepOpen: true,
				kind: 'skill',
				scope: 'workspace',
			},
		],
	);
});

test('buildPromptSuggestions lists workspace files for trailing @ mentions', () => {
	const suggestions = buildPromptSuggestions({
		input: 'Review @rea',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
		fileCandidates: [
			{ path: 'src/runtime.ts', kind: 'file' },
			{ path: 'README.md', kind: 'file' },
			{ path: 'docs/release-notes.md', kind: 'file' },
		],
	});

	assert.equal(suggestions[0]?.kind, 'file');
	assert.equal(suggestions[0]?.label, '@README.md');
	assert.deepEqual(suggestions[0]?.replaceRange, { start: 7, end: 11 });
	assert.equal(applyPromptSuggestion('Review @rea', suggestions[0]!), 'Review @README.md ');
});

test('buildPromptSuggestions lists directories before files for a bare @ mention', () => {
	const suggestions = buildPromptSuggestions({
		input: 'Attach @',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
		fileCandidates: [
			{ path: 'README.md', kind: 'file' },
			{ path: 'src', kind: 'directory' },
		],
	});

	assert.deepEqual(suggestions.map((suggestion) => suggestion.value), ['@src', '@README.md']);
	assert.equal(applyPromptSuggestion('Attach @', suggestions[0]!), 'Attach @src ');
});

test('findTrailingFileAttachment only triggers on the active @ token', () => {
	assert.deepEqual(findTrailingFileAttachment('Summarize @src/ind'), {
		start: 10,
		end: 18,
		query: 'src/ind',
	});
	assert.equal(findTrailingFileAttachment('email a@b.com please'), null);
	assert.equal(findTrailingFileAttachment('plain text'), null);
});

test('/mode offers only the harness postures the runtime acts on', () => {
	// `resolve_mode` falls back to `edit` for anything it does not know, so an
	// agent name selected here silently behaved as Ask Permission while
	// showing a different label. Agents are a separate axis; /mode is the
	// approval posture only.
	const suggestions = buildPromptSuggestions({
		input: '/mode ',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});

	assert.deepEqual(suggestions.map((suggestion) => suggestion.value), [
		'/mode edit',
		'/mode plan',
		'/mode dangerous-edit',
		'/mode auto',
	]);
});

test('/model never offers a "default" pseudo-entry', () => {
	// The list and the validator both only accept real llm ids: picking
	// "default" produced "Unknown model 'default'. Use /model to list." — an
	// option that could only ever fail.
	const suggestions = buildPromptSuggestions({
		input: '/model ',
		llms: LLMS,
		mcpServers: MCP_SERVERS,
	});
	assert.equal(
		suggestions.some((suggestion) => suggestion.value === '/model default'),
		false,
		'default must not be offered',
	);
	for (const suggestion of suggestions) {
		assert.ok(
			LLMS.some((llm) => suggestion.value === `/model ${llm.llm_id}`),
			`${suggestion.value} is not a real model`,
		);
	}
});
