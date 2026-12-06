import test from 'node:test';
import assert from 'node:assert/strict';

import {
	formatApprovalRowSummary,
	formatToolDiffStat,
	formatToolLabel,
	type ToolCallState,
} from '../../src/chat/tool-labels.js';

test('execute displays a task description while approvals still identify the actual command', () => {
	const args = '{"command":"npm test","description":"Run the regression tests"}';
	assert.equal(formatToolLabel('execute', args, 'running').arg, 'Run the regression tests');
	assert.match(formatApprovalRowSummary('execute', args)!.text, /npm test/);
	assert.doesNotMatch(formatApprovalRowSummary('execute', args)!.text, /regression/);
	for (const description of [null, '', '   ']) {
		assert.equal(formatToolLabel('execute', JSON.stringify({ command: 'npm test', description }), 'completed').arg, 'npm test');
	}
});

test('formatToolLabel maps current runtime tool names', () => {
	const cases: Array<[string, string, string, string | null]> = [
		['read_file', '{"path":"README.md"}', 'Read', 'README.md'],
		['write_file', '{"path":"src/app.ts"}', 'Wrote', 'src/app.ts'],
		['edit_file', '{"path":"src/app.ts"}', 'Edited', 'src/app.ts'],
		['hashline_edit', '{"path":"src/app.ts"}', 'Edited', 'src/app.ts'],
		['ls', '{"path":"src"}', 'Listed directory', 'src'],
		['glob', '{"pattern":"**/*.ts"}', 'Found files', '**/*.ts'],
		['glob', '{}', 'Found files', null],
		['grep', '{"pattern":"formatToolLabel"}', 'Searched code for', 'formatToolLabel'],
		['execute', '{"command":"git status"}', 'Ran command', 'git status'],
		['web_fetch', '{"url":"https://example.com"}', 'Fetched', 'https://example.com'],
		['duckduckgo_search', '{"query":"cairnly"}', 'Searched the web', 'cairnly'],
		['read_todos', '{}', 'Read todos', null],
		['write_todos', '{"todos":[]}', 'Updated todos', null],
		['add_todo', '{"content":"Run tests","active_form":"Running tests"}', 'Added todo', 'Run tests'],
		['update_todo_status', '{"todo_id":"t1","status":"completed"}', 'Updated todo', 't1'],
		['remove_todo', '{"todo_id":"t1"}', 'Removed todo', 't1'],
		['read_memory', '{}', 'Read memory', null],
		['list_memory', '{}', 'Listed memory', null],
		['read_memory_entry', '{"name":"Project"}', 'Read memory entry', 'Project'],
		['write_memory_entry', '{"name":"Project"}', 'Wrote memory entry', 'Project'],
		['append_memory', '{"content":"note"}', 'Appended memory', null],
		['forget_memory_entry', '{"name":"Project"}', 'Forgot memory entry', 'Project'],
		['read_active_plan', '{}', 'Read plan', null],
		['list_plans', '{}', 'Listed plans', null],
		['write_plan', '{"name":"Migration"}', 'Wrote plan', 'Migration'],
		['edit_plan', '{"slug":"migration"}', 'Edited plan', 'migration'],
		['create_artifact', '{"kind":"html","title":"Sales dashboard"}', 'Created artifact', 'Sales dashboard'],
		['list_artifacts', '{}', 'Listed artifacts', null],
		['view_artifact', '{"artifact":"/data/artifacts/ai-day.poster.jsx"}', 'Looked at artifact', null],
		['rename_artifact', '{"artifact":"/data/artifacts/q3.slides.jsx","title":"Q4 plan"}', 'Renamed artifact', 'Q4 plan'],
		['show_html', '{"title":"Latency by region","html":"<p>hi</p>"}', 'Showed', 'Latency by region'],
		['ask_user_question', '{"questions":[]}', 'Asked user question', null],
		['subagent', '{"description":"Inspect auth flow"}', 'Delegated to subagent', 'Inspect auth flow'],
		// The name in chats from before the rename.
		['task', '{"description":"Inspect auth flow"}', 'Delegated to subagent', 'Inspect auth flow'],
	];

	for (const [name, args, verb, arg] of cases) {
		assert.deepEqual(formatToolLabel(name, args, 'completed'), {
			verb,
			arg,
			matched: true,
		});
	}
});

test('formatToolLabel surfaces the path from still-streaming (incomplete) args', () => {
	// write_file/edit_file stream a large `content`, so the JSON is incomplete
	// for most of the call — but the leading path has already arrived.
	const partialWrite = '{"path":"src/app.ts","content":"export const a = 1;\\nexp';
	assert.deepEqual(formatToolLabel('write_file', partialWrite, 'running'), {
		verb: 'Writing',
		arg: 'src/app.ts',
		matched: true,
	});

	const partialEdit = '{"path":"src/app.ts","old_string":"const a = ';
	assert.deepEqual(formatToolLabel('edit_file', partialEdit, 'running'), {
		verb: 'Editing',
		arg: 'src/app.ts',
		matched: true,
	});

	// An escaped (e.g. Windows) path is unescaped correctly.
	assert.equal(
		formatToolLabel('read_file', '{"path":"C:\\\\repo\\\\a.ts","extra', 'running').arg,
		'C:\\repo\\a.ts',
	);
});

test('formatToolDiffStat counts added/removed lines while streaming', () => {
	// write_file: only added (content body), still streaming (no closing quote).
	assert.deepEqual(
		formatToolDiffStat('write_file', '{"path":"a.ts","content":"l1\\nl2\\nl3'),
		{ added: 3, removed: 0 },
	);
	// edit_file: old_string complete (removed), new_string streaming (added).
	assert.deepEqual(
		formatToolDiffStat('edit_file', '{"path":"a.ts","old_string":"a\\nb","new_string":"x\\ny\\nz'),
		{ added: 3, removed: 2 },
	);
	// Server-prefixed name still resolves.
	assert.deepEqual(
		formatToolDiffStat('filesystem:write_file', '{"path":"a.ts","content":"only one line'),
		{ added: 1, removed: 0 },
	);
	// hashline_edit (edit_format="hashline") reports added lines from new_content.
	assert.deepEqual(
		formatToolDiffStat('hashline_edit', '{"path":"a.ts","start_line":2,"new_content":"x\\ny'),
		{ added: 2, removed: 0 },
	);
	// Non-edit tools and empty bodies → null.
	assert.equal(formatToolDiffStat('read_file', '{"path":"a.ts"}'), null);
	assert.equal(formatToolDiffStat('write_file', '{"path":"a.ts"'), null);
});

test('formatToolLabel leaves removed legacy aliases raw', () => {
	for (const name of ['todo_write', 'TodoWrite', 'set_todos', 'update_todos', 'bash', 'cat']) {
		assert.deepEqual(formatToolLabel(name, '{}', 'completed'), {
			verb: name,
			arg: null,
			matched: false,
		});
	}
});

test('formatApprovalRowSummary uses current runtime tool names only', () => {
	assert.deepEqual(formatApprovalRowSummary('execute', { command: 'git status' }), {
		text: '$ git status',
		kind: 'command',
	});
	assert.deepEqual(formatApprovalRowSummary('write_file', { path: 'README.md' }), {
		text: 'Write README.md',
		kind: 'path',
	});
	assert.equal(formatApprovalRowSummary('bash', { command: 'git status' }), null);
	assert.equal(formatApprovalRowSummary('cat', { path: 'README.md' }), null);
});

test('formatToolLabel humanizes the browser_* family', () => {
	// 23 tools, one prefix matcher. The arg is whatever the user recognises:
	// the URL, the text, the selector — never the opaque `browserId`/`ref`.
	const cases: Array<[string, string, string, string | null]> = [
		['browser_navigate', '{"browserId":"b1","url":"https://example.com"}', 'Opened', 'https://example.com'],
		['browser_navigate_back', '{"browserId":"b1"}', 'Went back', null],
		['browser_navigate_forward', '{"browserId":"b1"}', 'Went forward', null],
		['browser_open_tab', '{"url":"https://example.com"}', 'Opened tab', 'https://example.com'],
		['browser_select_tab', '{"browserId":"b1"}', 'Switched tab', null],
		['browser_close_tab', '{"browserId":"b1"}', 'Closed tab', null],
		['browser_list_tabs', '{}', 'Listed tabs', null],
		['browser_click', '{"browserId":"b1","ref":"e42"}', 'Clicked', null],
		['browser_type', '{"browserId":"b1","text":"ship it"}', 'Typed', 'ship it'],
		['browser_press_key', '{"browserId":"b1","key":"Enter"}', 'Pressed', 'Enter'],
		['browser_scroll', '{"browserId":"b1","deltaY":400}', 'Scrolled', null],
		['browser_fill_form', '{"browserId":"b1","fields":[]}', 'Filled form', null],
		['browser_select_option', '{"browserId":"b1","ref":"e7","values":["a"]}', 'Selected option', 'a'],
		['browser_handle_dialog', '{"browserId":"b1","accept":true}', 'Answered dialog', null],
		['browser_resize', '{"browserId":"b1","width":1280,"height":800}', 'Resized viewport', null],
		['browser_wait_for', '{"browserId":"b1","text":"Ready"}', 'Waited for', 'Ready'],
		['browser_find', '{"browserId":"b1","text":"Submit"}', 'Found', 'Submit'],
		['browser_query', '{"browserId":"b1","selector":"button.primary"}', 'Queried', 'button.primary'],
		['browser_snapshot', '{"browserId":"b1"}', 'Read page', null],
		['browser_inspect_element', '{"browserId":"b1","ref":"e9"}', 'Inspected element', null],
		['browser_console_messages', '{"browserId":"b1","level":"error"}', 'Read console', 'error'],
		['browser_network_requests', '{"browserId":"b1","problemsOnly":true}', 'Read network requests', null],
		['browser_screenshot', '{"browserId":"b1"}', 'Captured screenshot', null],
	];

	for (const [name, args, verb, arg] of cases) {
		assert.deepEqual(formatToolLabel(name, args, 'completed'), { verb, arg, matched: true }, name);
	}
});

test('formatToolLabel keeps the three search verbs distinguishable', () => {
	// glob matches file *names*, grep matches file *contents*, web_search leaves
	// the machine. "Globbing" plus two flavours of "Searching for" made a dense
	// transcript impossible to skim at a glance.
	assert.equal(formatToolLabel('glob', '{"pattern":"**/*.ts"}', 'completed').verb, 'Found files');
	assert.equal(formatToolLabel('glob', '{"pattern":"**/*.ts"}', 'running').verb, 'Finding files');
	// No pattern → same verb, no arg. A separate "bare" phrasing just meant the
	// one tool had two names for itself.
	assert.equal(formatToolLabel('glob', '{}', 'completed').verb, 'Found files');
	assert.equal(formatToolLabel('grep', '{"pattern":"TODO"}', 'completed').verb, 'Searched code for');
	assert.equal(formatToolLabel('grep', '{"pattern":"TODO"}', 'running').verb, 'Searching code for');
	assert.equal(
		formatToolLabel('duckduckgo_search', '{"query":"cairnly"}', 'completed').verb,
		'Searched the web',
	);
});

test('formatToolLabel uses the in-flight tense for browser tools', () => {
	assert.equal(
		formatToolLabel('browser_navigate', '{"url":"https://example.com"}', 'running').verb,
		'Opening',
	);
	assert.equal(formatToolLabel('browser_click', '{"ref":"e42"}', 'started').verb, 'Clicking');
	assert.equal(
		formatToolLabel('browser_screenshot', '{}', 'running').verb,
		'Capturing screenshot',
	);
});

test('formatToolLabel leaves unknown browser_* actions on the raw name', () => {
	// Any MCP server can expose a tool that merely starts with `browser_`
	// (browser_use, browser_emulate_media, …). Claiming those with a generic
	// "Used browser" hides what the agent actually invoked — the word table is
	// the allow-list, and everything else keeps the honest raw-name fallback.
	assert.deepEqual(formatToolLabel('browser_emulate_media', '{}', 'completed'), {
		verb: 'browser_emulate_media',
		arg: null,
		matched: false,
	});
	assert.deepEqual(formatToolLabel('browser_use', '{"task":"buy it"}', 'completed'), {
		verb: 'browser_use',
		arg: null,
		matched: false,
	});
});

test('formatToolLabel never surfaces Object.prototype for hostile tool names', () => {
	// The action/domain tables are plain object literals; a bare `table[key]`
	// lookup would reach Object.prototype, so a tool named `browser_constructor`
	// used to crash the render ("keys is not iterable").
	assert.deepEqual(formatToolLabel('browser_constructor', '{}', 'completed'), {
		verb: 'browser_constructor',
		arg: null,
		matched: false,
	});
});

test('formatToolLabel humanizes browser tools from still-streaming args', () => {
	const partial = '{"browserId":"b1","text":"ship it';
	const label = formatToolLabel('browser_type', partial, 'running');
	assert.equal(label.verb, 'Typing');
	assert.equal(label.arg, 'ship it');
});

test('formatToolLabel humanizes the remaining runtime tools', () => {
	// These were the gaps left in the audit: memory's odd one out, the skill
	// tools, subagent controls, the clock and the desktop MCP probes. Every one
	// of them showed as raw snake_case in the transcript.
	const cases: Array<[string, string, string, string | null]> = [
		['search_memory', '{"query":"node path","scope":"global"}', 'Searched memory', 'node path'],
		['search_transcript', '{"query":"dev server port"}', 'Searched the conversation', 'dev server port'],
		['read_transcript', '{"ref":"0:3:0:49862"}', 'Read earlier conversation', null],
		['list_skills', '{}', 'Listed skills', null],
		['load_skill', '{"skill_name":"mr-workflow"}', 'Loaded skill', 'mr-workflow'],
		['read_skill_resource', '{"skill_name":"shadcn","resource_name":"cli.md"}', 'Read skill resource', 'cli.md'],
		['run_skill_script', '{"skill_name":"x","script_name":"go.py"}', 'Ran skill script', 'go.py'],
		['current_time', '{}', 'Checked the time', null],
		['check_subagent', '{"task_id":"t9"}', 'Checked subagent', 't9'],
		['check_task', '{"task_id":"t9"}', 'Checked subagent', 't9'],
		['answer_subagent', '{"task_id":"t9","answer":"yes"}', 'Answered subagent', 't9'],
		['list_active_tasks', '{}', 'Listed subagent tasks', null],
		['wait_tasks', '{"task_ids":["t9"]}', 'Waited for subagents', 't9'],
		['soft_cancel_task', '{"task_id":"t9"}', 'Stopped subagent', 't9'],
		['hard_cancel_task', '{"task_id":"t9"}', 'Stopped subagent', 't9'],
		['stop_subagent', '{"task_id":"t9"}', 'Stopped subagent', 't9'],
		['desktop_ping', '{}', 'Pinged desktop', null],
		['desktop_sleep', '{"ms":1000}', 'Waited', null],
	];

	for (const [name, args, verb, arg] of cases) {
		assert.deepEqual(formatToolLabel(name, args, 'completed'), { verb, arg, matched: true }, name);
	}
});

test('formatToolLabel uses the in-flight tense for the remaining tools', () => {
	assert.equal(formatToolLabel('search_memory', '{"query":"x"}', 'running').verb, 'Searching memory');
	assert.equal(formatToolLabel('load_skill', '{"skill_name":"x"}', 'started').verb, 'Loading skill');
	assert.equal(formatToolLabel('check_task', '{"task_id":"t9"}', 'running').verb, 'Checking subagent');
	assert.equal(formatToolLabel('current_time', '{}', 'running').verb, 'Checking the time');
});

test('formatToolLabel tolerates a server-alias prefix on browser tools', () => {
	assert.equal(
		formatToolLabel('desktop_mcp:browser_screenshot', '{}', 'completed').verb,
		'Captured screenshot',
	);
});

test('formatToolLabel renders zh-CN for the core families', () => {
	// The app ships full zh-CN localisation; the label module must follow, or
	// Chinese users see English verbs in an otherwise Chinese transcript.
	const cases: Array<[string, string, ToolCallState, string]> = [
		['read_file', '{"path":"a.ts"}', 'completed', '已读取'],
		['read_file', '{"path":"a.ts"}', 'running', '正在读取'],
		['write_file', '{"path":"a.ts"}', 'completed', '已写入'],
		['edit_file', '{"path":"a.ts"}', 'completed', '已编辑'],
		['glob', '{"pattern":"**/*.ts"}', 'completed', '已查找文件'],
		['grep', '{"pattern":"x"}', 'completed', '已搜索代码'],
		['execute', '{"command":"ls"}', 'completed', '已运行命令'],
		['web_fetch', '{"url":"https://a"}', 'completed', '已获取'],
	];
	for (const [name, args, state, verb] of cases) {
		assert.equal(formatToolLabel(name, args, state, 'zh-CN').verb, verb, name);
	}
});

test('formatToolLabel renders zh-CN browser verbs', () => {
	assert.equal(formatToolLabel('browser_click', '{}', 'completed', 'zh-CN').verb, '已点击');
	assert.equal(formatToolLabel('browser_screenshot', '{}', 'running', 'zh-CN').verb, '正在截图');
});

test('formatApprovalRowSummary renders zh-CN inline rows', () => {
	assert.deepEqual(formatApprovalRowSummary('execute', { command: 'ls' }, 'zh-CN'), {
		text: '$ ls',
		kind: 'command',
	});
	assert.deepEqual(formatApprovalRowSummary('read_file', { path: 'a.ts' }, 'zh-CN'), {
		text: '读取 a.ts',
		kind: 'path',
	});
});

test('formatToolLabel never claims an aborted call completed', () => {
	// A call whose turn was cut off never ran to completion: the past tense
	// ("Wrote a.ts") would claim work that did not happen. It reads what it was
	// doing and carries a localised Stopped tag instead.
	const write = formatToolLabel('write_file', '{"path":"a.ts"}', 'aborted');
	assert.equal(write.verb, 'Writing');
	assert.equal(write.stopped, 'Stopped');
	assert.equal(formatToolLabel('browser_click', '{}', 'aborted').verb, 'Clicking');
	assert.equal(formatToolLabel('write_file', '{"path":"a.ts"}', 'aborted', 'zh-CN').stopped, '已停止');
	// Finished calls stay in the past tense and carry no tag.
	const done = formatToolLabel('write_file', '{"path":"a.ts"}', 'completed');
	assert.equal(done.verb, 'Wrote');
	assert.equal(done.stopped, undefined);
	assert.equal(formatToolLabel('write_file', '{"path":"a.ts"}', 'error').stopped, undefined);
});

test('formatToolDiffStat does not count an escaped backslash-n as a newline', () => {
	// `split("\\n")` in source is JSON-encoded as `\\\\n`: one line, not two.
	assert.deepEqual(
		formatToolDiffStat('write_file', JSON.stringify({ path: 'a.ts', content: 'a.split("\\n")' })),
		{ added: 1, removed: 0 },
	);
	assert.deepEqual(
		formatToolDiffStat('write_file', JSON.stringify({ path: 'a.ts', content: 'x\\\ny' })),
		{ added: 2, removed: 0 },
	);
});

test('shorten never leaves a lone surrogate at the truncation boundary', () => {
	// 79 chars then an astral emoji: the cut lands between the surrogate halves.
	const hint = `${'a'.repeat(79)}\u{1F600}end`;
	const label = formatToolLabel('grep', JSON.stringify({ pattern: hint }), 'completed');
	assert.ok(label.arg);
	assert.doesNotMatch(label.arg ?? '', /[\uD800-\uDBFF]…$/);
});

test('DSH file names keep readable labels, approval targets and edit counts', () => {
  for (const [name, verb] of [['read', 'Read'], ['write', 'Wrote'], ['edit', 'Edited']]) {
    assert.deepEqual(formatToolLabel(name, '{"path":"src/a.py"}', 'completed'), {
      verb, arg: 'src/a.py', matched: true,
    });
    assert.deepEqual(formatApprovalRowSummary(name, { path: 'src/a.py' }), {
      text: (name === 'read' ? 'Read' : name === 'write' ? 'Write' : 'Edit') + ' src/a.py',
      kind: 'path',
    });
  }
  assert.deepEqual(formatToolDiffStat('edit', '{"old_string":"a","new_string":"b"}'), { added: 1, removed: 1 });
  assert.deepEqual(formatToolDiffStat('write', '{"content":"a"}'), { added: 1, removed: 0 });
});
