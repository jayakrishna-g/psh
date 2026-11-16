import test from 'node:test';
import assert from 'node:assert/strict';

import {
	AUTO_MODE_SELECTION,
	buildLlmPreferences,
	buildModeChangePreferences,
	buildModeSelectionPreferences,
	buildToolPreferences,
	compactDoneNotice,
	compactProgressNotice,
	getOverrideBlockReason,
	modeSelectionFor,
	modeSelectionLabel,
	parseSlashCommand,
} from '../src/commands.js';

test('parseSlashCommand handles renderer-equivalent slash commands', () => {
	assert.deepEqual(parseSlashCommand('/help'), { kind: 'help' });
	assert.deepEqual(parseSlashCommand('/status'), { kind: 'status' });
	assert.deepEqual(parseSlashCommand('/logout'), { kind: 'logout' });
	assert.deepEqual(parseSlashCommand('/cancel'), { kind: 'cancel' });
	assert.deepEqual(parseSlashCommand('/approve'), { kind: 'approve', persist: false });
	assert.deepEqual(parseSlashCommand('/approve always'), { kind: 'approve', persist: true });
	assert.deepEqual(parseSlashCommand('/approve workspace'), { kind: 'approve', persist: true });
	assert.deepEqual(parseSlashCommand('/deny'), { kind: 'deny' });
	assert.deepEqual(parseSlashCommand('/answer main'), { kind: 'answer', answers: ['main'] });
	assert.deepEqual(parseSlashCommand('/answer main | release'), { kind: 'answer', answers: ['main', 'release'] });
	assert.deepEqual(parseSlashCommand('/accept'), {
		kind: 'elicitation',
		action: 'accept',
		contentJson: null,
	});
	assert.deepEqual(parseSlashCommand('/accept {"city":"Seattle"}'), {
		kind: 'elicitation',
		action: 'accept',
		contentJson: '{"city":"Seattle"}',
	});
	assert.deepEqual(parseSlashCommand('/decline'), {
		kind: 'elicitation',
		action: 'decline',
		contentJson: null,
	});
	assert.deepEqual(parseSlashCommand('/cancel-request'), {
		kind: 'elicitation',
		action: 'cancel',
		contentJson: null,
	});
	assert.deepEqual(parseSlashCommand('/chats'), { kind: 'chatList', query: null });
	assert.deepEqual(parseSlashCommand('/chats launch notes'), { kind: 'chatList', query: 'launch notes' });
	assert.deepEqual(parseSlashCommand('/open chat_123'), { kind: 'chatOpen', chatId: 'chat_123' });
	assert.deepEqual(parseSlashCommand('/new'), { kind: 'chatNew' });
	assert.deepEqual(parseSlashCommand('/rename New chat title'), {
		kind: 'chatRename',
		title: 'New chat title',
	});
	assert.deepEqual(parseSlashCommand('/pin'), { kind: 'chatPin', pinned: true });
	assert.deepEqual(parseSlashCommand('/unpin'), { kind: 'chatPin', pinned: false });
	assert.deepEqual(parseSlashCommand('/archive'), { kind: 'chatArchive' });
	assert.deepEqual(parseSlashCommand('/fork msg_123'), { kind: 'chatFork', messageId: 'msg_123' });
	assert.deepEqual(parseSlashCommand('/variants msg_123'), { kind: 'chatVariants', messageId: 'msg_123' });
	assert.deepEqual(parseSlashCommand('/variant msg_456'), {
		kind: 'chatSelectVariant',
		messageId: 'msg_456',
	});
	assert.deepEqual(parseSlashCommand('/retry'), { kind: 'chatRetry', messageId: null });
	assert.deepEqual(parseSlashCommand('/retry last'), { kind: 'chatRetry', messageId: null });
	assert.deepEqual(parseSlashCommand('/retry msg_456'), { kind: 'chatRetry', messageId: 'msg_456' });
	assert.deepEqual(parseSlashCommand('/edit-message revise the last prompt'), {
		kind: 'chatEdit',
		messageId: null,
		content: 'revise the last prompt',
	});
	assert.deepEqual(parseSlashCommand('/edit-message msg_123 -- revised prompt'), {
		kind: 'chatEdit',
		messageId: 'msg_123',
		content: 'revised prompt',
	});
	assert.deepEqual(parseSlashCommand('/mode'), { kind: 'mode', mode: null });
	assert.deepEqual(parseSlashCommand('/mode default'), { kind: 'mode', mode: 'edit' });
	// `auto` is the Approve For Me posture, preserved rather than normalized
	// to `edit` (which would silently drop the auto approval mode).
	assert.deepEqual(parseSlashCommand('/mode auto'), { kind: 'mode', mode: 'auto' });
	assert.deepEqual(parseSlashCommand('/mode builder'), { kind: 'mode', mode: 'builder' });
	assert.deepEqual(parseSlashCommand('/model'), { kind: 'model', llmId: null });
	assert.deepEqual(parseSlashCommand('/model gpt-5.4'), { kind: 'model', llmId: 'gpt-5.4' });
	assert.deepEqual(parseSlashCommand('/tool'), { kind: 'tool', serverId: null });
	assert.deepEqual(parseSlashCommand('/tool docs'), { kind: 'tool', serverId: 'docs' });
});

test('parseSlashCommand returns invalid commands with helpful usage text', () => {
	assert.deepEqual(parseSlashCommand('/mode builder extra'), {
		kind: 'invalid',
		message: 'Usage: /mode [name|default]',
	});
	assert.deepEqual(parseSlashCommand('/tool maybe docs'), {
		kind: 'invalid',
		message: 'Usage: /tool [server_id]',
	});
	assert.deepEqual(parseSlashCommand('/open'), {
		kind: 'invalid',
		message: 'Usage: /open <chat_id>',
	});
	assert.deepEqual(parseSlashCommand('/rename'), {
		kind: 'invalid',
		message: 'Usage: /rename <title>',
	});
	assert.deepEqual(parseSlashCommand('/variant'), {
		kind: 'invalid',
		message: 'Usage: /variant <message_id>',
	});
	assert.deepEqual(parseSlashCommand('/retry msg_123 extra'), {
		kind: 'invalid',
		message: 'Usage: /retry [message_id|last]',
	});
	assert.deepEqual(parseSlashCommand('/edit-message'), {
		kind: 'invalid',
		message: 'Usage: /edit-message [message_id|last --] <content>',
	});
	assert.deepEqual(parseSlashCommand('/edit-message msg_123 --'), {
		kind: 'invalid',
		message: 'Usage: /edit-message [message_id|last --] <content>',
	});
	assert.deepEqual(parseSlashCommand('/approve later'), {
		kind: 'invalid',
		message: 'Usage: /approve [workspace]',
	});
	assert.deepEqual(parseSlashCommand('/deny now'), {
		kind: 'invalid',
		message: 'Usage: /deny',
	});
	assert.deepEqual(parseSlashCommand('/answer'), {
		kind: 'invalid',
		message: 'Usage: /answer <answer>[ | next answer]',
	});
	assert.deepEqual(parseSlashCommand('/decline now'), {
		kind: 'invalid',
		message: 'Usage: /decline',
	});
	assert.deepEqual(parseSlashCommand('/cancel-request now'), {
		kind: 'invalid',
		message: 'Usage: /cancel-request',
	});
	assert.deepEqual(parseSlashCommand('/unknown'), {
		kind: 'invalid',
		message: 'Unknown command: /unknown',
	});
	assert.deepEqual(parseSlashCommand('/agent builder'), {
		kind: 'invalid',
		message: 'Unknown command: /agent',
	});
	assert.deepEqual(parseSlashCommand('/workspace'), {
		kind: 'invalid',
		message: 'Unknown command: /workspace',
	});
	assert.deepEqual(parseSlashCommand('/update'), {
		kind: 'invalid',
		message: 'Unknown command: /update',
	});
	assert.deepEqual(parseSlashCommand('/llm default'), {
		kind: 'invalid',
		message: 'Unknown command: /llm',
	});
	assert.deepEqual(parseSlashCommand('/revise last -- revised prompt'), {
		kind: 'invalid',
		message: 'Unknown command: /revise',
	});
});

// normalizeComposerPreferences fills defaults for keys a patch never mentions
// (auto_mode, incognito, ...). Asserting a whole object would pin those
// defaults; assert the fields each helper actually owns instead.
function pick<T extends Record<string, unknown>>(value: T, keys: readonly string[]) {
	return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

test('command state helpers mirror web-client-style reset and guard behavior', () => {
	const KEYS = ['mode', 'llm_id', 'thinking_level', 'extra_tool_server_ids', 'disabled_mcp_server_ids'];

	assert.deepEqual(
		pick(
			buildModeChangePreferences(
				{
					mode: 'research',
					llm_id: 'gpt-5.4',
					extra_tool_server_ids: ['docs'],
					disabled_mcp_server_ids: ['runtime-search'],
				},
				'chat',
			),
			KEYS,
		),
		{
			mode: 'chat',
			// A posture change keeps the model and tools (desktop parity):
			// clearing them dropped the user's model and context denominator.
			llm_id: 'gpt-5.4',
			thinking_level: null,
			extra_tool_server_ids: ['docs'],
			disabled_mcp_server_ids: ['runtime-search'],
		},
	);

	assert.deepEqual(
		pick(
			buildLlmPreferences(
				{
					mode: 'chat',
					llm_id: null,
					extra_tool_server_ids: ['docs'],
					disabled_mcp_server_ids: ['runtime-search'],
				},
				'gpt-5.4',
			),
			KEYS,
		),
		{
			mode: 'chat',
			llm_id: 'gpt-5.4',
			thinking_level: null,
			extra_tool_server_ids: ['docs'],
			disabled_mcp_server_ids: ['runtime-search'],
		},
	);

	assert.deepEqual(
		pick(
			buildToolPreferences(
				{
					mode: 'chat',
					llm_id: 'gpt-5.4',
					extra_tool_server_ids: ['docs'],
					disabled_mcp_server_ids: ['runtime-search'],
				},
				['docs', 'browser', 'docs'],
			),
			KEYS,
		),
		{
			mode: 'chat',
			llm_id: 'gpt-5.4',
			thinking_level: null,
			extra_tool_server_ids: ['docs', 'browser'],
			disabled_mcp_server_ids: ['runtime-search'],
		},
	);

	assert.equal(
		getOverrideBlockReason(
			{
				mode: null,
				llm_id: null,
				extra_tool_server_ids: [],
			},
			true,
		),
		null,
	);
	assert.equal(
		getOverrideBlockReason(
			{
				mode: 'chat',
				llm_id: null,
				extra_tool_server_ids: [],
			},
			false,
		),
		'Mode defaults only for the selected mode.',
	);
});

test('Approve For Me is a mode selection, not a separate toggle', () => {
	// On the wire it is mode 'edit' + auto_mode true; the picker shows one
	// value because "Ask Permission + auto" is not a state a user should have
	// to reason about.
	const editing = { mode: 'edit', llm_id: 'gpt-5', extra_tool_server_ids: [], disabled_mcp_server_ids: [] };

	const auto = buildModeSelectionPreferences(editing, AUTO_MODE_SELECTION);
	assert.equal(auto.mode, 'edit');
	assert.equal(auto.auto_mode, true);

	const ask = buildModeSelectionPreferences(auto, 'edit');
	assert.equal(ask.mode, 'edit');
	assert.equal(ask.auto_mode, false);

	const plan = buildModeSelectionPreferences(auto, 'plan');
	assert.equal(plan.mode, 'plan');
	assert.equal(plan.auto_mode, false, 'Plan must not inherit an armed auto posture');

	const bypass = buildModeSelectionPreferences(auto, 'dangerous-edit');
	assert.equal(bypass.mode, 'dangerous-edit');
	assert.equal(bypass.auto_mode, false, 'Bypass loads no evaluator; auto is meaningless there');
});

test('the current selection reflects both mode and auto_mode', () => {
	assert.equal(modeSelectionFor({ mode: 'edit', llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [], auto_mode: true }), AUTO_MODE_SELECTION);
	assert.equal(modeSelectionFor({ mode: 'edit', llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [], auto_mode: false }), 'edit');
	assert.equal(modeSelectionFor({ mode: 'plan', llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [], auto_mode: false }), 'plan');
	// A stale auto behind another mode is not offered as Approve For Me.
	assert.equal(modeSelectionFor({ mode: 'dangerous-edit', llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [], auto_mode: true }), 'dangerous-edit');
});


test('the /mode command path reaches Approve For Me', () => {
	// Regression: `auto` used to be a legacy alias normalized to `edit`, so
	// going through the /mode command path silently produced Ask Permission
	// while the picker showed Approve For Me.
	const viaCommand = buildModeChangePreferences(
		{ mode: 'edit', llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [] },
		'auto',
	);
	assert.equal(viaCommand.mode, 'edit');
	assert.equal(viaCommand.auto_mode, true);

	const viaSelection = buildModeSelectionPreferences(
		{ mode: 'edit', llm_id: null, extra_tool_server_ids: [], disabled_mcp_server_ids: [] },
		'auto',
	);
	assert.deepEqual(
		{ mode: viaCommand.mode, auto_mode: viaCommand.auto_mode },
		{ mode: viaSelection.mode, auto_mode: viaSelection.auto_mode },
		'both entry points must agree',
	);
});

test('switching mode keeps the selected LLM and tools', () => {
	// Matches the desktop picker: a posture change is not a model change.
	// Clearing llm_id here is what made the CLI fall back to "Default" and
	// lose the context-window denominator after a mode switch.
	const current = {
		mode: 'edit',
		llm_id: 'gpt-5',
		extra_tool_server_ids: ['docs'],
		disabled_mcp_server_ids: ['srv-2'],
		thinking_level: 'high',
	};

	const auto = buildModeChangePreferences(current, 'auto');
	assert.equal(auto.mode, 'edit');
	assert.equal(auto.auto_mode, true);
	assert.equal(auto.llm_id, 'gpt-5', 'mode switch must keep the model');
	assert.deepEqual(auto.extra_tool_server_ids, ['docs'], 'mode switch must keep tools');
	assert.equal(auto.thinking_level, 'high');

	const plan = buildModeChangePreferences(auto, 'plan');
	assert.equal(plan.mode, 'plan');
	assert.equal(plan.auto_mode, false);
	assert.equal(plan.llm_id, 'gpt-5');
});

test('the status line names Approve For Me rather than the underlying mode', () => {
	// Stored as mode 'edit' + auto_mode, but the user picked one thing; showing
	// "Ask Permission" for it contradicts the picker.
	assert.equal(
		modeSelectionLabel({ mode: 'edit', auto_mode: true }),
		'Approve For Me',
	);
	assert.equal(
		modeSelectionLabel({ mode: 'edit', auto_mode: false }),
		'Ask Permission',
	);
	assert.equal(
		modeSelectionLabel({ mode: 'plan', auto_mode: false }),
		'Plan',
	);
});

test('/compact is a command with no arguments', () => {
	assert.deepEqual(parseSlashCommand('/compact'), { kind: 'compact' });
	assert.deepEqual(parseSlashCommand('/compact extra'), {
		kind: 'invalid',
		message: 'Usage: /compact',
	});
});

test('compaction feedback shows elapsed seconds', () => {
	// Compaction can sit on a model for minutes; a static "Compacting…" reads
	// as a hang. The elapsed counter proves the command is still working.
	assert.equal(compactProgressNotice(0), 'Compacting conversation… 0s');
	assert.equal(compactProgressNotice(1000), 'Compacting conversation… 1s');
	assert.equal(compactProgressNotice(12_400), 'Compacting conversation… 12s');
	// Sub-second ticks before the first whole second must not show "0s" twice
	// with a jump — they floor, they do not round.
	assert.equal(compactProgressNotice(999), 'Compacting conversation… 0s');
});

test('the compaction result names how long it took', () => {
	assert.equal(compactDoneNotice('completed', 0), 'Conversation compacted in 0s.');
	assert.equal(compactDoneNotice('completed', 4200), 'Conversation compacted in 4s.');
	assert.equal(compactDoneNotice('skipped', 1500), 'Nothing to compact yet (1s).');
});
