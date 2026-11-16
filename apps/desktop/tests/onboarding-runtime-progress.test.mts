import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  RUNTIME_PROGRESS_STAGES,
  runtimeProgressModel,
} from '../src/renderer/src/features/onboarding/steps/runtime-progress.ts';

test('runtime lifecycle phases collapse into four user-facing setup milestones', () => {
  assert.deepEqual(RUNTIME_PROGRESS_STAGES, [
    'preparing',
    'included_files',
    'starting',
    'final_checks',
  ]);

  const expected = new Map([
    ['idle', 0],
    ['staging', 0],
    ['warming', 1],
    ['spawning', 2],
    ['waiting_for_process', 2],
    ['checking_health', 3],
    ['checking_ready', 3],
  ]);

  for (const [phase, currentStageIndex] of expected) {
    const model = runtimeProgressModel(phase, false);
    assert.equal(model.currentStageIndex, currentStageIndex, phase);
    assert.equal(model.currentStep, currentStageIndex + 1, phase);
    assert.equal(model.totalSteps, 4, phase);
    assert.equal(model.status, 'working', phase);
  }

  assert.deepEqual(runtimeProgressModel('ready', true), {
    status: 'ready',
    currentStageIndex: 4,
    currentStep: 4,
    totalSteps: 4,
    progressValue: 100,
  });
  assert.equal(runtimeProgressModel('failed', false).status, 'failed');
});

test('startup progress copy avoids implementation terminology', () => {
  const testDir = fileURLToPath(new URL('.', import.meta.url));
  const localization = JSON.parse(readFileSync(
    `${testDir}../../../packages/localization/renderer/en/onboarding.json`,
    'utf8',
  )) as Record<string, string>;
  const progressKeys = [
    'setup_progress_preparing_title',
    'setup_progress_preparing_desc',
    'setup_progress_included_files_title',
    'setup_progress_included_files_desc',
    'setup_progress_included_files_hint',
    'setup_progress_starting_title',
    'setup_progress_starting_desc',
    'setup_progress_final_checks_title',
    'setup_progress_final_checks_desc',
    'setup_progress_ready_title',
    'setup_progress_ready_desc',
    'setup_progress_failed_title',
    'setup_progress_failed_desc',
  ];

  for (const key of progressKeys) {
    assert.equal(typeof localization[key], 'string', `${key} must be localized`);
    assert.doesNotMatch(
      localization[key],
      /\b(runtime|python|process|api|health|packaged|bootstrap|archive|binary|pyapp)\b/i,
      `${key} leaks implementation terminology`,
    );
  }
});


test('startup activity has localized copy and unknown phases fall back safely', async () => {
  const { runtimeStartupDescriptionKey } = await import('../src/renderer/src/lib/runtime-startup-copy.ts');
  for (const phase of ['waiting_for_operation', 'waiting_for_process', 'initializing', 'migrating',
    'opening_storage', 'recovering_scratchpad', 'recovering_prompts', 'initializing_services',
    'waiting_for_health', 'waiting_for_ready']) {
    const key = runtimeStartupDescriptionKey(phase);
    assert.ok(key, phase);
    for (const language of ['en', 'zh-CN']) {
      const copy = JSON.parse(readFileSync(new URL(`../../../packages/localization/renderer/${language}/onboarding.json`, import.meta.url), 'utf8'));
      assert.equal(typeof copy[key], 'string', `${language}: ${phase}`);
      assert.ok(copy[key].length > 0);
    }
  }
  for (const phase of [undefined, 'future_phase', 'ready', 'failed', '__proto__', 'constructor']) {
    assert.equal(runtimeStartupDescriptionKey(phase), null);
  }
});
