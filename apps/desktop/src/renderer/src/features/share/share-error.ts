/**
 * Localized copy for share failures (chats and artifacts).
 *
 * The runtime's share routes answer with a stable `code` alongside an English
 * message (see `local_runtime/chat/share.py`): `session_expired`, or
 * `<chat|artifact>_share_<reason>`. Known codes map to a key in the `chat`
 * namespace; anything else gets the generic failure copy rather than
 * untranslated runtime text.
 */

import { isRuntimeError } from 'cairnly-runtime-bindings/api';

const CHAT_SHARE_ERROR_KEYS: Record<string, string> = {
  session_expired: 'share_chat_error_session_expired',
  chat_share_unreachable: 'share_chat_error_unreachable',
  chat_share_too_large: 'share_chat_error_too_large',
  chat_share_empty: 'share_chat_error_empty',
  chat_share_incognito: 'share_chat_error_incognito',
  chat_share_unavailable: 'share_chat_error_unavailable',
  chat_share_unconfigured: 'share_chat_error_unavailable',
  chat_share_not_found: 'share_chat_error_not_found',
  chat_share_expired: 'share_chat_error_expired',
};

const ARTIFACT_SHARE_ERROR_KEYS: Record<string, string> = {
  session_expired: 'share_artifact_error_session_expired',
  artifact_share_unreachable: 'share_artifact_error_unreachable',
  artifact_share_too_large: 'share_artifact_error_too_large',
  artifact_share_incognito: 'share_artifact_error_incognito',
  artifact_share_unavailable: 'share_artifact_error_unavailable',
  artifact_share_unconfigured: 'share_artifact_error_unavailable',
  artifact_share_not_found: 'share_artifact_error_not_found',
  artifact_share_expired: 'share_artifact_error_expired',
  artifact_share_missing: 'share_artifact_error_missing',
};

function errorKey(error: unknown, keys: Record<string, string>, fallback: string): string {
  if (isRuntimeError(error)) {
    const key = keys[error.code];
    if (key) return key;
  }
  return fallback;
}

export function shareChatErrorKey(error: unknown): string {
  return errorKey(error, CHAT_SHARE_ERROR_KEYS, 'share_chat_failed');
}

export function shareArtifactErrorKey(error: unknown): string {
  return errorKey(error, ARTIFACT_SHARE_ERROR_KEYS, 'share_artifact_failed');
}
