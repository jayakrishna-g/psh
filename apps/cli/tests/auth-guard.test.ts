import test from 'node:test';
import assert from 'node:assert/strict';

import { NOT_LOGGED_IN_MESSAGE, requireAuthenticated } from '../src/auth-guard.js';

test('requireAuthenticated returns the current user when logged in', async () => {
	const user = await requireAuthenticated('http://runtime.test', {
		fetchUser: async () => ({ id: 'user_123', username: 'tester' }),
		stderr: () => undefined,
	});

	assert.equal(user?.id, 'user_123');
});

test('requireAuthenticated prints login guidance when not logged in', async () => {
	const chunks: string[] = [];
	const user = await requireAuthenticated('http://runtime.test', {
		fetchUser: async () => null,
		stderr: (chunk) => chunks.push(chunk),
	});

	assert.equal(user, null);
	assert.equal(chunks.join(''), `${NOT_LOGGED_IN_MESSAGE}\n`);
});

test('requireAuthenticated maps runtime auth probe 500s to login guidance', async () => {
	const chunks: string[] = [];
	const error = Object.assign(new Error('An internal error occurred.'), {
		status: 500,
		code: 'internal_error',
		request_id: 'req_123',
	});
	const user = await requireAuthenticated('http://runtime.test', {
		fetchUser: async () => {
			throw error;
		},
		stderr: (chunk) => chunks.push(chunk),
	});

	assert.equal(user, null);
	assert.equal(chunks.join(''), `${NOT_LOGGED_IN_MESSAGE}\n`);
});
