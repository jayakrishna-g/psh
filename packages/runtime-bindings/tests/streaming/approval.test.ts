import test from 'node:test';
import assert from 'node:assert/strict';

import {
	buildDenyApprovalResponse,
	buildQuestionAnswerResponse,
	buildToolApprovalResponse,
	formatApprovalCallSummary,
	isQuestionApprovalCall,
	pendingApprovalFromEvent,
	parseApprovalQuestions,
} from '../../src/chat/approval.js';

test('approval helpers parse ask-user-question payloads', () => {
	const questions = parseApprovalQuestions({
		questions: [
			{
				question: 'Which branch?',
				options: ['main', 'release'],
				multiple: true,
				recommended: 'main',
			},
			{
				question: 'Deploy now?',
				options: ['yes', 'no'],
				recommended: 'later',
			},
			{ options: ['ignored'] },
		],
	});

	assert.deepEqual(questions, [
		{
			question: 'Which branch?',
			options: ['main', 'release'],
			multiple: true,
			recommended: 'main',
		},
		{
			question: 'Deploy now?',
			options: ['yes', 'no'],
			multiple: false,
			recommended: null,
		},
	]);
	assert.equal(isQuestionApprovalCall({ tool_name: 'ask_user_question' }), true);
	assert.equal(isQuestionApprovalCall({ tool_name: 'server:ask_user_question' }), true);
	assert.equal(isQuestionApprovalCall({ tool_name: 'execute' }), false);
});

test('approval helpers build separate decisions and question answers', () => {
	const calls = [
		{ tool_call_id: 'exec-1', tool_name: 'execute', args: { command: 'npm test' } },
		{ tool_call_id: 'question-1', tool_name: 'ask_user_question', args: { questions: [] } },
	];

	assert.deepEqual(buildToolApprovalResponse(calls, true, { persist: true }), {
		decisions: {
			'exec-1': { approved: true, persist: true },
		},
		answers: {},
	});

	assert.deepEqual(buildDenyApprovalResponse(calls), {
		decisions: {
			'exec-1': { approved: false, message: 'User denied.' },
		},
		answers: {
			'question-1': { cancelled: true, message: 'User cancelled.' },
		},
	});

	assert.deepEqual(buildQuestionAnswerResponse(calls[1], ['main']), {
		decisions: {},
		answers: {
			'question-1': { cancelled: false, answers: ['main'] },
		},
	});
});

test('approval helpers format compact call summaries', () => {
	assert.equal(
		formatApprovalCallSummary({
			tool_call_id: 'exec-1',
			tool_name: 'execute',
			args: { command: 'npm test' },
		}),
		'$ npm test',
	);
	assert.equal(
		formatApprovalCallSummary({
			tool_call_id: 'unknown-1',
			tool_name: 'custom_tool',
			args: { value: 1 },
		}),
		'custom_tool { "value": 1 }',
	);
});

test('approval helpers normalize approval_request events', () => {
	assert.deepEqual(
		pendingApprovalFromEvent({
			type: 'approval_request',
			request_id: 'approval-1',
			tool_calls: [
				{ tool_call_id: 'call-1', tool_name: 'execute' },
				{ tool_call_id: 'bad' },
			],
		}),
		{
			request_id: 'approval-1',
			tool_calls: [{ tool_call_id: 'call-1', tool_name: 'execute' }],
		},
	);
	assert.equal(pendingApprovalFromEvent({ type: 'status' }), null);
});
