/**
 * Localized copy for chat turn failures.
 *
 * Mirrors features/settings/lib/llm-provider-error.ts, for the other half of
 * the LLM surface: that one reports failures while adding a provider, this one
 * reports failures during a turn. The runtime composes an English sentence for
 * logs, the CLI and the VS Code extension, but cannot know the desktop's UI
 * language, so it also sends a stable `code` and the provider's own wording.
 *
 * `detail` is deliberately not translated — it is the provider's phrasing (for
 * example "max_tokens must be <= 8192") and only it knows what went wrong.
 *
 * Codes ending in `_user` are the variants for a model the user configured
 * themselves; the runtime picks between them, because only it knows whether
 * the model came from the marketplace catalog (no settings the user can fix)
 * or from their own provider.
 */

import type { ChatErrorInfo } from 'cairnly-runtime-bindings/stream-manager';
import type { TFunction } from 'i18next';

/**
 * Codes the runtime attaches to a chat failure, mapped to their key in the
 * `errors` namespace. Codes absent from this map (or errors with no code at
 * all) fall back to the runtime's English message, which is always present.
 */
const CHAT_ERROR_KEYS: Record<string, string> = {
  // Request the user can change
  invalid_request_error: 'chat_error_invalid_request_error',
  context_length_exceeded: 'chat_error_context_length_exceeded',
  unsupported_parameter: 'chat_error_unsupported_parameter',
  content_policy_violation: 'chat_error_content_policy_violation',
  guardrail_blocked: 'chat_error_guardrail_blocked',
  image_fetch_error: 'chat_error_image_fetch_error',
  model_no_image_support: 'chat_error_model_no_image_support',
  // Model access, platform-managed credentials
  authentication_error: 'chat_error_authentication_error',
  permission_error: 'chat_error_permission_error',
  model_not_found: 'chat_error_model_not_found',
  model_config_error: 'chat_error_model_config_error',
  budget_exceeded: 'chat_error_budget_exceeded',
  session_unauthorized: 'chat_error_session_unauthorized',
  // Platform model access, decided per signed-in user
  identity_required: 'chat_error_identity_required',
  model_access_denied: 'chat_error_model_access_denied',
  model_access_revoked: 'chat_error_model_access_revoked',
  model_access_pending: 'chat_error_model_access_pending',
  model_access_unavailable: 'chat_error_model_access_unavailable',
  // Model access, the user's own provider
  authentication_error_user: 'chat_error_authentication_error_user',
  permission_error_user: 'chat_error_permission_error_user',
  model_not_found_user: 'chat_error_model_not_found_user',
  connection_error_user: 'chat_error_connection_error_user',
  model_config_error_user: 'chat_error_model_config_error_user',
  // Transient
  rate_limit_error: 'chat_error_rate_limit_error',
  timeout: 'chat_error_timeout',
  connection_error: 'chat_error_connection_error',
  service_unavailable: 'chat_error_service_unavailable',
  upstream_internal_error: 'chat_error_upstream_internal_error',
  bad_gateway: 'chat_error_bad_gateway',
  upstream_error: 'chat_error_upstream_error',
  mid_stream_failure: 'chat_error_mid_stream_failure',
  invalid_model_output: 'chat_error_invalid_model_output',
  proxy_error: 'chat_error_proxy_error',
  http_rejected: 'chat_error_http_rejected',
  // Local environment
  tool_prefix_conflict: 'chat_error_tool_prefix_conflict',
  service_unreachable: 'chat_error_service_unreachable',
};

/**
 * Codes whose copy interpolates `{{detail}}` into the sentence itself rather
 * than appending it. If the runtime ever omits the detail for one of these we
 * fall back to its English message rather than render a sentence with a hole.
 */
const CODES_REQUIRING_DETAIL = new Set(['tool_prefix_conflict']);

/**
 * Localized, user-facing text for a chat turn failure.
 *
 * @param error The runtime's English message; used whenever `info` carries a
 *   code this build does not know.
 * @param info The structured code/detail from the runtime, or null.
 * @param t A `t` bound to the `errors` namespace.
 */
export function chatErrorMessage(
  error: string | null | undefined,
  info: ChatErrorInfo | null | undefined,
  t: TFunction,
): string {
  const fallback = error ?? t('generic');
  if (!info?.code) return fallback;

  const key = CHAT_ERROR_KEYS[info.code];
  if (!key) return fallback;

  const detail = typeof info.detail === 'string' ? info.detail.trim() : '';
  if (!detail && CODES_REQUIRING_DETAIL.has(info.code)) return fallback;

  let message = t(key, { detail });
  if (detail && !CODES_REQUIRING_DETAIL.has(info.code)) {
    message += t('chat_error_provider_said', { detail });
  }
  return message;
}
