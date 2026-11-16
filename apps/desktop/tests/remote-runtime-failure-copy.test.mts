import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { remoteRuntimeFailureCopy } from '../src/renderer/src/features/workspace/lib/remote-runtime-failure-copy.ts';

for (const locale of ['en', 'zh-CN']) {
  const messages = JSON.parse(readFileSync(
    new URL(`../../../packages/localization/renderer/${locale}/notifications.json`, import.meta.url), 'utf8',
  )).remote_workspace;
  const copy = Object.fromEntries(Object.entries(messages).map(([key, value]) => [
    key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), value,
  ])) as Parameters<typeof remoteRuntimeFailureCopy>[1];

  test(`${locale}: an SSH daemon version mismatch does not claim newer data`, () => {
    const result = remoteRuntimeFailureCopy({
      kind: 'runtime_incompatible', code: 'runtime_identity_mismatch',
      phase: 'start', message: 'The remote runtime could not start.', retryable: true,
    }, copy);
    assert.notEqual(result.message, messages.update_required_message);
    assert.equal(result.message, messages.version_mismatch_message);
    assert.ok(result.title && result.message);
  });

  test(`${locale}: a real data compatibility failure still requests an update`, () => {
    assert.deepEqual(remoteRuntimeFailureCopy({
      kind: 'runtime_incompatible', code: 'runtime_too_old_for_data',
      phase: 'start', message: 'This data requires a newer runtime.', retryable: false,
    }, copy), { title: messages.update_required_title, message: messages.update_required_message });
  });

  test(`${locale}: a missing Python prerequisite tells the user what to restore`, () => {
    const result = remoteRuntimeFailureCopy({
      kind: 'runtime_install', code: 'remote_python_unavailable',
      phase: 'check', message: 'Python unavailable', retryable: false,
    }, copy);
    assert.ok(messages.python_required_title && messages.python_required_message);
    assert.deepEqual(result, { title: messages.python_required_title, message: messages.python_required_message });
  });

  test(`${locale}: a responding Runtime failure does not claim the machine is unreachable or stopped`, () => {
    const result = remoteRuntimeFailureCopy({ kind: 'runtime_validation', code: 'runtime_validation_failed' }, copy);
    assert.ok(messages.validation_failed_title && messages.validation_failed_message);
    assert.deepEqual(result, { title: messages.validation_failed_title, message: messages.validation_failed_message });
    assert.notEqual(result.message, messages.runtime_failed_message);
    assert.notEqual(result.message, messages.authentication_failed_message);
  });
}
