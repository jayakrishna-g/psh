import test from 'node:test';
import assert from 'node:assert/strict';

import {
	RuntimeError,
	isRuntimeConnectivityError,
	isRuntimeConnectivityErrorMessage,
	isRuntimeUnauthorizedCode,
	isRuntimeUnauthorizedError,
	isRuntimeVersionIncompatibleCode,
	isVersionIncompatibleError,
	normalizeChatRecord,
	runtimeErrorMessage,
} from '../../src/runtime-api/api.js';
test('normalizeChatRecord preserves a suspended deferred interaction and defaults to null', () => {
	assert.equal(normalizeChatRecord({ chat_id: 'c1' }).pending_deferred, null);

	const withApproval = normalizeChatRecord({
		chat_id: 'c1',
		pending_deferred: {
			kind: 'approval',
			request_id: 'req-1',
			tool_calls: [{ tool_call_id: 'call-1', tool_name: 'write_file' }],
		},
	});
	assert.equal(withApproval.pending_deferred?.kind, 'approval');
	assert.equal(withApproval.pending_deferred?.request_id, 'req-1');
	assert.equal(withApproval.pending_deferred?.tool_calls?.[0]?.tool_name, 'write_file');
});
test('runtime error classifiers distinguish auth, version, and connectivity failures', () => {
	const unauthorized = new RuntimeError(401, {
		code: 'unauthenticated',
		message: 'Login required',
		request_id: 'req-auth',
	});
	const versionMismatch = new RuntimeError(409, {
		code: 'client_version_incompatible',
		message: 'client_version_incompatible',
		request_id: 'req-version',
	});
	const gatewayDown = new RuntimeError(503, {
		code: 'gateway_unreachable',
		message: 'Cannot reach the server',
		request_id: 'req-network',
	});

	assert.equal(isRuntimeUnauthorizedError(unauthorized), true);
	assert.equal(isRuntimeUnauthorizedCode('unauthorized'), true);
	assert.equal(isRuntimeUnauthorizedCode('token_expired'), true);
	assert.equal(isRuntimeConnectivityError(unauthorized), false);
	assert.equal(isRuntimeVersionIncompatibleCode(versionMismatch.code), true);
	assert.equal(isVersionIncompatibleError(versionMismatch), true);
	assert.equal(isRuntimeConnectivityError(versionMismatch), false);
	assert.equal(isRuntimeConnectivityError(gatewayDown), true);
	assert.equal(isRuntimeConnectivityError(new Error('Failed to fetch')), true);
	assert.equal(isRuntimeConnectivityErrorMessage('ERR_INTERNET_DISCONNECTED'), true);
	assert.equal(runtimeErrorMessage('raw failure'), 'raw failure');
});