import assert from 'node:assert/strict';
import test from 'node:test';
import { RuntimeError } from 'cairnly-runtime-bindings/api';
import { shareArtifactErrorKey, shareChatErrorKey } from '../src/renderer/src/features/share/share-error.ts';

test('runtime share error codes map to localized copy', () => {
  const error = (code: string) => new RuntimeError(503, { code, message: 'English from the runtime', request_id: 'r' });

  assert.equal(shareChatErrorKey(error('session_expired')), 'share_chat_error_session_expired');
  assert.equal(shareChatErrorKey(error('chat_share_unreachable')), 'share_chat_error_unreachable');
  assert.equal(shareChatErrorKey(error('chat_share_too_large')), 'share_chat_error_too_large');
  assert.equal(shareChatErrorKey(error('chat_share_empty')), 'share_chat_error_empty');
  assert.equal(shareChatErrorKey(error('chat_share_incognito')), 'share_chat_error_incognito');
  assert.equal(shareChatErrorKey(error('chat_share_unavailable')), 'share_chat_error_unavailable');
  assert.equal(shareChatErrorKey(error('chat_share_unconfigured')), 'share_chat_error_unavailable');
  assert.equal(shareChatErrorKey(error('chat_share_failed')), 'share_chat_failed');
  assert.equal(shareChatErrorKey(new Error('offline')), 'share_chat_failed');
  assert.equal(shareArtifactErrorKey(error('artifact_share_incognito')), 'share_artifact_error_incognito');
  // A chat's code never picks artifact copy, and vice versa.
  assert.equal(shareArtifactErrorKey(error('chat_share_too_large')), 'share_artifact_failed');

});
