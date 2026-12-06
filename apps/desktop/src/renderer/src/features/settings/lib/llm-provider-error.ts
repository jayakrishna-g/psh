/**
 * Localized copy for LLM provider failures.
 *
 * The runtime composes an English sentence for logs, the CLI and the VS Code
 * extension, but it cannot know the desktop's UI language. It therefore also
 * sends a stable `code` plus the structured facts behind the failure
 * (`upstream_status`, `provider_detail`) in the error envelope's `details`.
 * This module turns those back into a sentence in the user's language.
 *
 * `provider_detail` is deliberately not translated — it is the provider's own
 * wording (for example "Invalid API key provided") and only it knows what went
 * wrong on its side.
 */

import { isRuntimeError, runtimeErrorMessage } from 'cairnly-runtime-bindings/api';
import type { TFunction } from 'i18next';

/**
 * Error codes the runtime attaches to LLM provider failures, mapped to their
 * key in the `errors` namespace. Codes absent from this map (or errors with no
 * code at all) fall back to the runtime's own English message, which is always
 * present.
 */
const LLM_ERROR_KEYS: Record<string, string> = {
  provider_base_url_required: 'llm_error_provider_base_url_required',
  provider_api_key_required: 'llm_error_provider_api_key_required',
  upstream_unauthorized: 'llm_error_upstream_unauthorized',
  upstream_forbidden: 'llm_error_upstream_forbidden',
  upstream_not_found: 'llm_error_upstream_not_found',
  upstream_rate_limited: 'llm_error_upstream_rate_limited',
  upstream_unavailable: 'llm_error_upstream_unavailable',
  upstream_error: 'llm_error_upstream_error',
  upstream_timeout: 'llm_error_upstream_timeout',
  upstream_unreachable: 'llm_error_upstream_unreachable',
  upstream_invalid_url: 'llm_error_upstream_invalid_url',
  upstream_invalid_response: 'llm_error_upstream_invalid_response',
};

/**
 * Codes whose copy interpolates `{{status}}`. If the runtime ever omits the
 * status for one of these we fall back to its English message rather than
 * render "HTTP " with a hole in it.
 */
const CODES_REQUIRING_STATUS = new Set([
  'upstream_unauthorized',
  'upstream_forbidden',
  'upstream_not_found',
  'upstream_rate_limited',
  'upstream_unavailable',
  'upstream_error',
]);

type ProviderErrorDetails = {
  upstream_status?: unknown;
  provider_detail?: unknown;
};

function detailsOf(error: unknown): ProviderErrorDetails {
  if (!isRuntimeError(error)) return {};
  const details = error.details;
  return details && typeof details === 'object' ? (details as ProviderErrorDetails) : {};
}

/**
 * Localized, user-facing text for an LLM provider error.
 *
 * @param error Anything thrown by the LLM registry client calls.
 * @param t A `t` bound to the `errors` namespace.
 */
export function llmProviderErrorMessage(error: unknown, t: TFunction): string {
  const fallback = runtimeErrorMessage(error, t('generic'));
  if (!isRuntimeError(error)) return fallback;

  const key = LLM_ERROR_KEYS[error.code];
  if (!key) return fallback;

  const { upstream_status: rawStatus, provider_detail: rawDetail } = detailsOf(error);
  const status = typeof rawStatus === 'number' ? rawStatus : undefined;
  if (status === undefined && CODES_REQUIRING_STATUS.has(error.code)) return fallback;

  let message = t(key, { status });

  const detail = typeof rawDetail === 'string' ? rawDetail.trim() : '';
  if (detail) {
    message += t('llm_error_provider_said', { detail });
  }
  return message;
}
