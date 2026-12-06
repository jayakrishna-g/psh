import test from 'node:test';
import assert from 'node:assert/strict';

import { parseEntryCommand } from '../src/cli-command.js';

test('parseEntryCommand defaults to chat mode', () => {
	assert.deepEqual(parseEntryCommand([]), { kind: 'chat', chatId: null });
	assert.deepEqual(parseEntryCommand(['chat']), { kind: 'chat', chatId: null });
	assert.deepEqual(parseEntryCommand(['login']), { kind: 'login' });
});

test('parseEntryCommand supports version checks without runtime bootstrap', () => {
	assert.deepEqual(parseEntryCommand(['--version']), { kind: 'version' });
	assert.deepEqual(parseEntryCommand(['-v']), { kind: 'version' });
	assert.deepEqual(parseEntryCommand(['version']), { kind: 'version' });
});

test('parseEntryCommand opens a workspace from a path or explicit open command', () => {
	assert.deepEqual(parseEntryCommand(['.']), { kind: 'open', path: '.' });
	assert.deepEqual(parseEntryCommand(['/tmp/project']), {
		kind: 'open',
		path: '/tmp/project',
	});
	assert.deepEqual(parseEntryCommand(['open', '../project']), {
		kind: 'open',
		path: '../project',
	});
	assert.throws(() => parseEntryCommand(['open']), /Usage: cairnly open/);
	assert.throws(() => parseEntryCommand(['open', 'one', 'two']), /Usage: cairnly open/);
});

test('parseEntryCommand parses headless run flags and prompt text', () => {
	assert.deepEqual(
		parseEntryCommand([
			'run',
			'--mode',
			'chat',
			'--model',
			'gpt-5.4',
			'--tool',
			'docs',
			'--tool',
			'browser',
			'--scope',
			'global',
			'--chat',
			'chat_123',
			'--output',
			'markdown',
			'Write',
			'a',
			'summary',
		]),
		{
			kind: 'run',
			options: {
				prompt: 'Write a summary',
				mode: 'chat',
				llmId: 'gpt-5.4',
				toolIds: ['docs', 'browser'],
				scope: 'global',
				chatId: 'chat_123',
				json: false,
				output: 'markdown',
			},
		},
	);
});

test('parseEntryCommand treats --json as json output alias', () => {
	assert.deepEqual(parseEntryCommand(['run', '--json', 'hello']), {
		kind: 'run',
		options: {
			prompt: 'hello',
			mode: null,
			llmId: null,
			toolIds: [],
			scope: 'workspace',
			chatId: null,
			json: true,
			output: 'json',
		},
	});
});

test('parseEntryCommand treats default and legacy auto modes as Ask Permission', () => {
	assert.deepEqual(parseEntryCommand(['run', '--mode', 'default', 'hello']), {
		kind: 'run',
		options: {
			prompt: 'hello',
			mode: 'edit',
			llmId: null,
			toolIds: [],
			scope: 'workspace',
			chatId: null,
			json: false,
			output: 'text',
		},
	});

	assert.deepEqual(parseEntryCommand(['run', '--mode', 'auto', 'hello']), {
		kind: 'run',
		options: {
			prompt: 'hello',
			mode: 'edit',
			llmId: null,
			toolIds: [],
			scope: 'workspace',
			chatId: null,
			json: false,
			output: 'text',
		},
	});
});

test('parseEntryCommand rejects invalid flags and missing prompts', () => {
	assert.throws(() => parseEntryCommand(['run']), /Usage: cairnly run/);
	assert.throws(() => parseEntryCommand(['run', '--scope', 'team', 'hello']), /Invalid --scope value/);
	assert.throws(() => parseEntryCommand(['run', '--unknown', 'hello']), /Unknown flag/);
	assert.throws(() => parseEntryCommand(['run', '--agent', 'chat', 'hello']), /Unknown flag/);
});

test('parseEntryCommand parses runtime status flags', () => {
	assert.deepEqual(
		parseEntryCommand(['runtime', 'status', '--user-id', 'scoped-user', '--json']),
		{
			kind: 'runtime',
			options: {
				subcommand: 'status',
				userId: 'scoped-user',
				json: true,
			},
		},
	);
});

test('parseEntryCommand rejects unsupported runtime flags', () => {
	assert.throws(() => parseEntryCommand(['runtime']), /Usage: cairnly runtime/);
	assert.throws(() => parseEntryCommand(['runtime', 'doctor']), /Usage: cairnly runtime/);
	assert.throws(() => parseEntryCommand(['runtime', 'start', '--json']), /does not accept --json/);
});
