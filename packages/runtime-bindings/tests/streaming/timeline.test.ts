import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTimeline } from '../../src/chat/timeline.js';

test('buildTimeline preserves image content parts', () => {
	const timeline = buildTimeline([
		{ type: 'text', content: 'See this' },
		{ type: 'image', url: 'https://example.com/image.png' },
		{ type: 'text', content: 'done' },
	]);

	assert.equal(timeline.length, 3);
	assert.deepEqual(timeline[0], { kind: 'text', content: 'See this' });
	assert.deepEqual(timeline[1], {
		kind: 'image',
		part: { type: 'image', url: 'https://example.com/image.png' },
	});
	assert.deepEqual(timeline[2], { kind: 'text', content: 'done' });
});

test('buildTimeline preserves published scratch references', () => {	const timeline = buildTimeline([
		{
			type: 'scratch_ref',
			scratchType: 'file',
			refId: 'ref_output1234',
			token: 'scratch:file:ref_output1234',
			providerId: 'local',
			displayName: 'result.txt',
			target: {
				kind: 'local_content',
				contentId: `sha256:${'a'.repeat(64)}`,
				mediaType: 'text/plain',
				sizeBytes: 6,
				sha256: 'a'.repeat(64),
			},
		},
	]);

	assert.equal(timeline.length, 1);
	assert.equal(timeline[0]?.kind, 'scratch-ref');
});

test('buildTimeline keeps a result that arrived beside its call inside the run', () => {
	const timeline = buildTimeline([
		{ type: 'tool_call', id: 'a', name: 'execute', args: '{"command":"ls"}', state: 'completed' },
		{ type: 'tool_result', id: 'a', name: 'execute', output: 'README.md' },
		{ type: 'tool_call', id: 'b', name: 'execute', args: '{"command":"pwd"}', state: 'running' },
	]);

	// One activity group with both calls: the result merged into its call
	// instead of standing between them as an orphan row.
	assert.equal(timeline.length, 1);
	const group = timeline[0];
	assert.equal(group?.kind, 'activity-group');
	const steps = group?.kind === 'activity-group' ? group.steps : [];
	assert.deepEqual(
		steps.map((step) => (step.kind === 'tool-call' ? [step.item.id, step.item.state, step.item.output ?? null] : [step.kind])),
		[['a', 'completed', 'README.md'], ['b', 'running', null]],
	);
});

test('buildTimeline still surfaces a result whose call is missing', () => {
	const timeline = buildTimeline([
		{ type: 'tool_result', id: 'gone', name: 'execute', output: 'done' },
		{ type: 'tool_call', id: 'c', name: 'execute', args: '{}', state: 'running' },
	]);
	assert.deepEqual(timeline.map((item) => item.kind), ['tool-result-orphan', 'activity-group']);
});

