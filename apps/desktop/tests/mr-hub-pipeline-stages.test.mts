/**
 * The Build tab, grouped the way a pipeline actually runs.
 *
 * The shapes here are the ones the runtime really returns: GitLab jobs with a
 * stage, external Jenkins/Harness builds that reach GitLab only as commit
 * statuses, and `failure_details` — the same jobs a third time, carrying the
 * log tail. Getting one merge of those three wrong is how a job appears twice
 * with two different "logs" links, which is what the flat table did.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import type { MrPipelineStatus } from '../src/renderer/src/features/mr-hub/api.js';
import { buildMrActionPrompt } from '../src/renderer/src/features/mr-hub/lib/mr-agent-prompts.js';
import type { MrChatContext } from '../src/renderer/src/features/mr-hub/lib/mr-chat-context.js';
import {
  buildStages,
  failingJobs,
  needsAttention,
  pipelineFailureDigest,
} from '../src/renderer/src/features/mr-hub/lib/pipeline-stages.js';

type Latest = NonNullable<MrPipelineStatus['latest']>;

function latest(overrides: Partial<Latest> = {}): Latest {
  return {
    id: 1,
    status: 'failed',
    jobs: [],
    jenkins_jobs: [],
    failed_jobs: [],
    ...overrides,
  } as Latest;
}

test('jobs are grouped into stages, in pipeline order', () => {
  const stages = buildStages(
    latest({
      jobs: [
        { id: 1, name: 'lint', stage: 'check', status: 'success' },
        { id: 2, name: 'unit', stage: 'test', status: 'failed' },
        { id: 3, name: 'types', stage: 'check', status: 'success' },
      ],
    }),
  );

  assert.deepEqual(
    stages.map((stage) => stage.name),
    ['check', 'test'],
  );
  assert.deepEqual(
    stages[0]!.jobs.map((job) => job.name),
    ['lint', 'types'],
  );
  assert.equal(stages[0]!.status, 'success');
  assert.equal(stages[1]!.status, 'failed');
  assert.equal(stages[1]!.failedCount, 1);
});

test('a failure sorts to the top of its stage', () => {
  // The reason anyone opens this tab is that something went red; making them
  // scan a stage of twelve green jobs for it is the wrong default.
  const stages = buildStages(
    latest({
      jobs: [
        { id: 1, name: 'a', stage: 'test', status: 'success' },
        { id: 2, name: 'b', stage: 'test', status: 'success' },
        { id: 3, name: 'c', stage: 'test', status: 'failed' },
      ],
    }),
  );

  assert.equal(stages[0]!.jobs[0]!.name, 'c');
});

test('an external build is grouped under the system that ran it', () => {
  // Jenkins and Harness reach GitLab as commit statuses and have no stage.
  // This is what the user sees in the GitLab UI too: job `cairnly-dev-feat`,
  // stage `harness`.
  const stages = buildStages(
    latest({
      external_statuses: [
        {
          name: 'cairnly-dev-feat',
          status: 'failed',
          provider: 'harness',
          target_url: 'https://harness.example.com/pipelines/abc',
          log: 'container exit 1',
        },
      ],
    }),
  );

  assert.equal(stages[0]!.name, 'harness');
  assert.equal(stages[0]!.jobs[0]!.name, 'cairnly-dev-feat');
  assert.equal(stages[0]!.jobs[0]!.trace, 'container exit 1');
  assert.equal(stages[0]!.jobs[0]!.source, 'external');
});

test('a job is not listed twice when it arrives from two sources', () => {
  // The runtime seeds `jenkins_jobs` by NAME match over the GitLab jobs and
  // then appends the real external builds to the same list. Rendering
  // [...jobs, ...jenkins_jobs] — which the tab did — showed a
  // Jenkins-triggering GitLab job twice, with two different log links.
  const stages = buildStages(
    latest({
      jobs: [
        { id: 7, name: 'trigger-jenkins', stage: 'build', status: 'failed', web_url: 'g/7' },
      ],
      jenkins_jobs: [
        { id: 7, name: 'trigger-jenkins', stage: 'build', status: 'failed', web_url: 'g/7' },
      ],
      failure_details: [
        {
          id: 7,
          name: 'trigger-jenkins',
          stage: 'build',
          status: 'failed',
          trace_tail: 'boom',
          failure_category: 'build',
        },
      ],
    }),
  );

  const all = stages.flatMap((stage) => stage.jobs);
  assert.equal(all.length, 1);
  assert.equal(all[0]!.trace, 'boom');
  assert.equal(all[0]!.failureCategory, 'build');
});

test('a job allowed to fail is not something to go and fix', () => {
  // It turns the pipeline yellow, not red. Listing it sends people to fix
  // something the project already decided not to care about.
  const stages = buildStages(
    latest({
      jobs: [
        { id: 1, name: 'flaky', stage: 'test', status: 'failed', allow_failure: true },
        { id: 2, name: 'real', stage: 'test', status: 'failed' },
      ],
    }),
  );

  assert.equal(stages[0]!.failedCount, 1);
  assert.deepEqual(
    failingJobs(stages).map((job) => job.name),
    ['real'],
  );
  assert.equal(needsAttention(stages[0]!.jobs.find((j) => j.name === 'flaky')!), false);
});

test('a red pipeline always shows a red job', () => {
  // An external failure the runtime folded into failure_details but that never
  // came back as a commit status. Without a fallback the panel showed the
  // pipeline as failed with nothing failing in it.
  const stages = buildStages(
    latest({
      failure_details: [
        {
          name: 'harness build',
          stage: 'harness',
          status: 'failed',
          trace_tail: 'exit 1',
          web_url: 'https://harness.example.com/x',
        },
      ],
    }),
  );

  assert.equal(failingJobs(stages).length, 1);
  assert.equal(failingJobs(stages)[0]!.name, 'harness build');
});

test('the digest names the stage, the job and the end of the log', () => {
  const stages = buildStages(
    latest({
      jobs: [{ id: 1, name: 'unit', stage: 'test', status: 'failed' }],
      failure_details: [
        {
          id: 1,
          name: 'unit',
          stage: 'test',
          status: 'failed',
          failure_category: 'unit_test',
          trace_tail: 'AssertionError: expected 1 to equal 2',
        },
      ],
    }),
  );

  const digest = pipelineFailureDigest(stages)!;
  assert.match(digest, /test → unit/);
  assert.match(digest, /unit_test/);
  assert.match(digest, /AssertionError/);
});

test('one enormous log cannot crowd out the instructions', () => {
  const stages = buildStages(
    latest({
      jobs: [{ id: 1, name: 'build', stage: 'build', status: 'failed' }],
      failure_details: [
        { id: 1, name: 'build', stage: 'build', status: 'failed', trace_tail: 'x'.repeat(50_000) },
      ],
    }),
  );

  const digest = pipelineFailureDigest(stages, { maxCharsPerJob: 1_000 })!;
  assert.ok(digest.length < 3_000, `digest was ${digest.length} characters`);
  // A job fails at the end, so the end is the half worth keeping.
  assert.match(digest, /characters trimmed/);
});

test('a green pipeline produces no digest at all', () => {
  const stages = buildStages(
    latest({ status: 'success', jobs: [{ id: 1, name: 'unit', stage: 'test', status: 'success' }] }),
  );

  assert.equal(pipelineFailureDigest(stages), null);
});

test('a Harness failure with no console log still says what broke', () => {
  // Harness exposes no console API. The run's own failure message is all
  // there is, and an empty block reads as a bug in cairnly.
  const stages = buildStages(
    latest({
      external_statuses: [
        {
          name: 'cairnly-dev-feat',
          status: 'failed',
          provider: 'harness',
          failure_detail: 'step "build image" exited 1',
          log_unavailable: 'Harness exposes no console log for this task.',
        },
      ],
    }),
  );

  const digest = pipelineFailureDigest(stages)!;
  assert.match(digest, /step "build image" exited 1/);
});

test('the failures reach the agent instead of a tool call', () => {
  // Otherwise the pipeline action opens by fetching what the screen already
  // had — a wasted turn, and one that cannot work for a Harness log, which
  // only the runtime can read with the user's stored token.
  const ctx: MrChatContext = {
    projectId: 1516,
    iid: 427,
    title: 'Some MR',
    webUrl: 'https://gitlab.example/x/-/merge_requests/427',
    sourceBranch: 'feat/thing',
    targetBranch: 'master',
    pipelineFailures: pipelineFailureDigest(buildStages(latest({ jobs: [{ id: 1, name: 'unit', stage: 'test', status: 'failed' }] }))),
  };

  const prompt = buildMrActionPrompt('pipeline', ctx);
  assert.match(prompt, /MR Hub has already read this pipeline/);
  assert.match(prompt, /test → unit/);
  // The tool is still there for more of a log, or for a pipeline that moved on.
  assert.match(prompt, /mr_hub__get_mr_pipeline_logs/);
});

test('without a digest the prompt still tells the agent how to get one', () => {
  const ctx: MrChatContext = {
    projectId: 1516,
    iid: 427,
    title: 'Some MR',
    webUrl: 'https://gitlab.example/x/-/merge_requests/427',
    sourceBranch: 'feat/thing',
    targetBranch: 'master',
  };

  const prompt = buildMrActionPrompt('pipeline', ctx);
  assert.doesNotMatch(prompt, /MR Hub has already read this pipeline/);
  assert.match(prompt, /otherwise call mr_hub__get_mr_pipeline_logs/);
});

/**
 * A Harness commit status is one line in GitLab — `cairnly-dev-feat` — but the run
 * behind it has eleven stages with their own states and their own console
 * logs. Rendering the single line is what made the Build tab useless for
 * triage: it said the pipeline was red without saying which stage broke.
 */
test('a provider that reports stages is shown as those stages, not one row', () => {
  const stages = buildStages(
    latest({
      external_statuses: [
        {
          name: 'cairnly-dev-feat',
          provider: 'harness',
          status: 'failed',
          target_url: 'https://harness.example.com/#/pipelines/detail?uuid=run-1',
          pipeline_state: 'failed',
          stages: [
            { name: 'lint', state: 'success' },
            { name: 'tests', state: 'failed', log: 'make: *** [test] Error 2' },
            { name: 'CI_BUILD_MAC', state: 'canceled', log: 'canceled by failed pipeline' },
          ],
        },
      ],
    }),
  );

  assert.equal(stages.length, 1);
  assert.equal(stages[0].name, 'harness');
  assert.deepEqual(
    stages[0].jobs.map((job) => job.name),
    ['tests', 'CI_BUILD_MAC', 'lint'],
  );
  const tests = stages[0].jobs.find((job) => job.name === 'tests');
  assert.equal(tests?.status, 'failed');
  assert.equal(tests?.trace, 'make: *** [test] Error 2');
});

test('a stage the provider allows to fail is not something to go and fix', () => {
  const stages = buildStages(
    latest({
      external_statuses: [
        {
          name: 'cairnly-dev-feat',
          provider: 'harness',
          status: 'failed',
          stages: [
            { name: 'CI_CODE_REVIEW', state: 'failed', allow_failure: true },
            { name: 'tests', state: 'failed', log: 'boom' },
          ],
        },
      ],
    }),
  );

  assert.deepEqual(
    stages[0].jobs.filter(needsAttention).map((job) => job.name),
    ['tests'],
  );
});

test("a provider's own word for broken still reads as failed", () => {
  const stages = buildStages(
    latest({
      external_statuses: [
        {
          name: 'cairnly-dev-feat',
          provider: 'harness',
          status: 'failed',
          // Harness says `excepted` when the infrastructure fell over.
          stages: [{ name: 'setup', state: 'excepted', message: 'runner lost' }],
        },
      ],
    }),
  );

  assert.equal(stages[0].status, 'failed');
  assert.equal(stages[0].jobs[0].status, 'failed');
  assert.equal(stages[0].jobs[0].failureDetail, 'runner lost');
});

test('a provider that reports no stages still shows its single row', () => {
  const stages = buildStages(
    latest({
      external_statuses: [
        {
          name: 'my-jenkins-build',
          provider: 'jenkins',
          status: 'failed',
          target_url: 'https://jenkins.internal/job/x/12',
          trace_tail: 'BUILD FAILED',
        },
      ],
    }),
  );

  assert.deepEqual(
    stages[0].jobs.map((job) => job.name),
    ['my-jenkins-build'],
  );
  assert.equal(stages[0].jobs[0].trace, 'BUILD FAILED');
});

test('a failed stage with no output says so rather than looking empty', () => {
  const stages = buildStages(
    latest({
      external_statuses: [
        {
          name: 'cairnly-dev-feat',
          provider: 'harness',
          status: 'failed',
          stages: [{ name: 'tests', state: 'failed' }],
        },
      ],
    }),
  );

  assert.match(stages[0].jobs[0].logUnavailable ?? '', /No console output/);
});
