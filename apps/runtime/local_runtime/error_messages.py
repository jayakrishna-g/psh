"""User-facing error message humanization.

Gateway/model errors otherwise reach the user as raw dumps — e.g. a
``ModelHTTPError`` stringifies to ``"status_code: 502, model_name: ..., body:
{...}"`` and a gateway ``HTTPStatusError`` surfaces the upstream response body
verbatim. These helpers map known HTTP status codes (and a couple of well-known
error-text patterns) to short, actionable sentences. The raw error is still
logged at the call sites; only the *displayed* text is rewritten.

This module is intentionally dependency-light (no runtime imports) so it can be
shared by both the socket prompt handler and the per-chat agent stream without
creating an import cycle.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

__all__ = [
    "HumanizedError",
    "error_body_type",
    "humanize_error",
    "humanize_error_text",
    "humanize_exception",
]


@dataclass(frozen=True, slots=True)
class HumanizedError:
    """A failure resolved into everything a client needs to present it.

    ``message`` is English and always present — the CLI, the VS Code extension
    and the logs render it directly, and the desktop falls back to it for a
    code it does not know. ``code`` is the stable identifier the desktop maps
    to localized copy. ``detail`` is the provider's own wording, kept apart
    because it is never translated: only the provider knows what it said.
    """

    message: str
    code: str | None = None
    detail: str | None = None

# Error types emitted by llm-proxy's ``cairnly_error.error_body``. These are more
# specific than the HTTP status (many providers answer 500 for a request the
# user must change), so they win when present.
_TYPE_MESSAGES: dict[str, str] = {
    "identity_required": "Sign in to use hosted models.",
    "model_access_revoked": "Access to this model has been revoked. Choose another model or contact an admin.",
    "model_access_denied": "You do not have access to this model. Choose another model.",
    "model_access_pending": "Access to this model has not been checked. Choose another model or ask an admin to refresh access.",
    "model_access_unavailable": "Model access could not be checked. Please try again shortly.",
    "context_length_exceeded": (
        "This conversation is too long for the model's context window. "
        "Start a new chat or shorten your message."
    ),
    # Catalog/gateway models run on platform-managed credentials. Telling the
    # user to check a key or a Base URL points at a setting they do not have —
    # see _USER_CONFIGURED_TYPE_MESSAGES for the copy when the model is theirs.
    "authentication_error": (
        "This model's credentials aren't working. Pick a different model — "
        "this one needs an admin fix."
    ),
    "permission_error": (
        "Access to this model was denied. Pick a different model and try again."
    ),
    "model_not_found": (
        "The selected model isn't available. Pick a different model and try again."
    ),
    "content_policy_violation": (
        "The model provider blocked this request under its content policy."
    ),
    "invalid_request_error": (
        "The model service rejected the request. Try a shorter message or a different model."
    ),
    "unsupported_parameter": (
        "The selected model doesn't support one of the requested options "
        "(such as thinking or tool use). Turn it off, or pick a different model."
    ),
    "guardrail_blocked": (
        "A safety guardrail blocked this request. Edit your message and try again."
    ),
    "model_config_error": (
        "This model is misconfigured and can't be used. Pick a different model — "
        "an admin needs to fix its catalog entry."
    ),
    "rate_limit_error": (
        "The model is rate limited right now. Please wait a moment and try again."
    ),
    "budget_exceeded": (
        "The usage budget for this model has been used up. "
        "Contact your workspace admin or pick a different model."
    ),
    "image_fetch_error": (
        "The model couldn't download an attached image. "
        "Re-attach the file and try again."
    ),
    "invalid_model_output": (
        "The model returned a response that couldn't be read. "
        "Try again, or pick a different model."
    ),
    "mid_stream_failure": (
        "The model stopped part-way through its response. Please try again."
    ),
    "timeout": "LLM is taking too long to respond",
    # The hop that failed is gateway → provider, server-side. The user's own
    # connection is not the problem and checking it wastes their time.
    "connection_error": (
        "Couldn't reach the model service. Please try again in a moment."
    ),
    "service_unavailable": (
        "The model service is temporarily unavailable. Please try again in a moment."
    ),
    "upstream_internal_error": (
        "The model service failed while handling the request. Please try again."
    ),
    "bad_gateway": (
        "The model gateway couldn't reach the model. Please try again in a moment."
    ),
    "upstream_error": (
        "The model service is temporarily unavailable. Please try again in a moment."
    ),
    "proxy_error": "The model gateway rejected the request.",
}

# Overrides for models the user configured themselves (Settings → Models). The
# same provider failure is actionable here — there is a key and a Base URL they
# own — so the copy points at the setting instead of at an admin. Wording is
# kept in step with the provider-registry copy in errors.json, which reports
# these same failures while adding or editing the provider.
_USER_CONFIGURED_TYPE_MESSAGES: dict[str, str] = {
    "authentication_error": (
        "The provider rejected the API key for this model. "
        "Check the key in Settings → Models."
    ),
    "permission_error": (
        "The API key is valid but not permitted to use this model. "
        "Check the key's permissions with the provider."
    ),
    "model_not_found": (
        "The provider doesn't have this model. "
        "Check the model name and Base URL in Settings → Models."
    ),
    "connection_error": (
        "Couldn't reach the provider. Check its Base URL and that the server is running."
    ),
    "model_config_error": (
        "This provider's configuration is invalid. Check its Base URL in Settings → Models."
    ),
}

# ``upstream_error`` says only "something broke upstream". When a status code is
# also present it is the better signal, so the type must not shadow it.
_GENERIC_TYPES = frozenset({"upstream_error"})

# Access-failure statuses whose provider-body ``type`` cannot be trusted.
_ACCESS_STATUS_TYPES: dict[int, str] = {
    401: "authentication_error",
    403: "permission_error",
    404: "model_not_found",
}

# Noise prefixes the providers/litellm stack wrap around the real sentence.
_DETAIL_PREFIXES = re.compile(
    r"^(?:litellm\.)?[A-Za-z]*(?:Error|Exception)\s*(?:-|:)\s*",
)
_DETAIL_MAX_CHARS = 240


def _structured_error(error_body: Any) -> tuple[str | None, str | None]:
    """Pull ``(type, message)`` out of an OpenAI-shaped error body.

    Handles both the wrapped shape llm-proxy emits (``{"error": {...}}``) and
    the flat shape direct-provider calls deliver: the openai SDK unwraps the
    envelope (``body.get("error", body)``) before pydantic-ai stores it on
    ``ModelHTTPError``, so user-configured models arrive as the
    inner ``{"message": ..., "type": ...}`` dict.
    """
    if not isinstance(error_body, dict):
        return None, None
    error = error_body.get("error", error_body)
    if isinstance(error, str):
        return None, error.strip() or None
    if not isinstance(error, dict):
        return None, None
    err_type = error.get("type")
    message = error.get("message")
    return (
        err_type if isinstance(err_type, str) and err_type else None,
        message if isinstance(message, str) and message.strip() else None,
    )


def error_body_type(error_body: Any) -> str | None:
    """Stable error type from a gateway/provider error body, either shape.

    For retry/compaction decisions that need the type without composing a
    user-facing message.
    """
    return _structured_error(error_body)[0]


def _clean_detail(detail: str | None) -> str | None:
    """Condense a provider message to one short line, or drop it if it is a dump.

    Only structured provider messages reach this — free-form exception text is
    never appended, so internal dumps ("status_code: 502, body: {...}") can't
    leak into the UI.
    """
    if not detail:
        return None
    text = " ".join(detail.split())
    low = text.lower()
    if "status_code:" in low or "traceback" in low or "unhandled errors in a taskgroup" in low:
        return None
    # Providers often nest their own wrapper twice ("litellm.BadRequestError:
    # OpenAIException - <real message>").
    for _ in range(2):
        stripped = _DETAIL_PREFIXES.sub("", text, count=1)
        if stripped == text:
            break
        text = stripped
    text = text.strip()
    if not text:
        return None
    if len(text) > _DETAIL_MAX_CHARS:
        text = text[: _DETAIL_MAX_CHARS - 1].rstrip() + "…"
    return text


def _with_detail(message: str, detail: str | None) -> str:
    if not detail:
        return message
    if detail.lower() in message.lower():
        return message
    return f"{message} ({detail})"


def _status_message(status: int) -> tuple[str, str] | None:
    """``(code, message)`` for a known HTTP status, or ``None`` to fall through.

    Reached when the gateway sent no structured error type — a bare status from
    api-gateway or a provider the proxy did not classify.
    """
    if status in (401, 403):
        return (
            "session_unauthorized",
            "The model service rejected the request as unauthorized. Please sign in again.",
        )
    if status == 429:
        return (
            "rate_limit_error",
            "The model is rate limited right now. Please wait a moment and try again.",
        )
    if status in (408, 504):
        return ("timeout", "LLM is taking too long to respond")
    if 500 <= status < 600:
        return (
            "service_unavailable",
            "The model service is temporarily unavailable. Please try again in a moment.",
        )
    if status == 400:
        return (
            "invalid_request_error",
            "The model service rejected the request. "
            "Try a shorter message or a different model.",
        )
    if 400 <= status < 500:
        return (
            "http_rejected",
            f"The model service rejected the request (HTTP {status}).",
        )
    return None


def _is_mcp_tool_conflict(msg: str) -> bool:
    """Two MCP servers expose a tool with the same name. pydantic-ai's hint
    named ``tool_prefix`` for ``MCPServer`` and names ``.prefixed()`` for v2's
    ``MCPToolset``."""
    return ("tool_prefix" in msg and "name conflicts" in msg) or (
        "name conflicts with existing tool" in msg and "multiple MCP servers" in msg
    )


def humanize_error(
    error: str | None,
    *,
    status_code: int | None = None,
    error_body: Any | None = None,
    model_is_user_configured: bool = False,
) -> HumanizedError:
    """Classify a failure into a stable code, English text, and provider detail.

    ``error_body`` is the structured OpenAI-shaped payload from the gateway. Its
    error ``type`` distinguishes failures that share a status code, and its
    ``message`` is carried separately so the desktop can append the provider's
    own (untranslated) wording to a translated sentence.

    ``model_is_user_configured`` selects between the two audiences for the same
    provider failure: a user who owns the key and Base URL can fix it, while a
    marketplace/gateway model exposes no such setting and needs an admin. The
    default is the safer one — never invent a setting the user does not have.

    ``message`` is always populated: it is what the CLI, the VS Code extension
    and the logs show, and what the desktop falls back to for an unknown code.
    """
    msg = error or ""
    err_type, err_message = _structured_error(error_body)
    low = f"{msg}\n{err_message or ''}".lower()

    # Some gateways report model/request compatibility failures with a 5xx
    # status even though retrying the same request cannot succeed. Preserve
    # this safe, actionable semantic detail before applying broad HTTP-status
    # fallbacks such as "temporarily unavailable".
    explicitly_rejects_images = any(
        phrase in low
        for phrase in (
            "not compatible with images",
            "not compatible with image input",
            "does not support images",
            "does not support image input",
            "doesn't support images",
            "doesn't support image input",
            "image input is not supported",
            "image inputs are not supported",
        )
    )
    text_only_model_received_image = (
        any(
            phrase in low
            for phrase in (
                "only supports text input",
                "supports only text input",
                "text-only model",
            )
        )
        and "image" in low
    )
    detail = _clean_detail(err_message)

    if explicitly_rejects_images or text_only_model_received_image:
        return HumanizedError(
            message=(
                "The selected model does not support images. "
                "Choose a model that supports images and try again."
            ),
            code="model_no_image_support",
            detail=None,
        )

    try:
        status = int(status_code) if status_code is not None else None
    except (TypeError, ValueError):
        status = None

    # Provider bodies use the provider's own type vocabulary — OpenAI even
    # labels auth failures "invalid_request_error" — so for access failures
    # the HTTP status is the reliable signal whenever a provider body is
    # present. llm-proxy's own types already agree with these statuses, so
    # this is a no-op for gateway errors. A bare 401/403 with no provider
    # body stays on the _status_message path: that is the user's own cairnly
    # session expiring, not a provider credential.
    if (err_type is not None or err_message is not None) and status in _ACCESS_STATUS_TYPES and err_type not in {
        "identity_required", "model_access_denied", "model_access_revoked", "model_access_pending", "model_access_unavailable"
    }:
        err_type = _ACCESS_STATUS_TYPES[status]

    typed = None
    code = err_type
    if model_is_user_configured:
        typed = _USER_CONFIGURED_TYPE_MESSAGES.get(err_type or "")
        if typed is not None:
            # Distinct code: the same failure gets different copy per audience,
            # and the renderer localizes by code alone.
            code = f"{err_type}_user"
    if typed is None:
        typed = _TYPE_MESSAGES.get(err_type or "")
    # A generic type paired with a 4xx would otherwise render the request the
    # caller must fix as a transient "try again later".
    type_is_generic_for_status = (
        err_type in _GENERIC_TYPES and status is not None and 400 <= status < 500
    )
    if typed and not type_is_generic_for_status:
        return HumanizedError(_with_detail(typed, detail), code, detail)

    if status is not None:
        mapped = _status_message(status)
        if mapped:
            status_code_name, status_text = mapped
            return HumanizedError(
                _with_detail(status_text, detail), status_code_name, detail
            )

    if _is_mcp_tool_conflict(msg):
        match = re.search(r"name conflicts with existing tool from .*?: '([^']+)'", msg) or re.search(
            r"'(\w+)'", msg
        )
        tool_name = match.group(1) if match else "unknown"
        return HumanizedError(
            # Config servers' tools are namespaced by server (mcp/tool_names.py),
            # and the config's `tool_prefix` was never read, so renaming a server
            # is the advice that works.
            message=(
                f"Tool name conflict: two tools are named '{tool_name}'. "
                f"Rename or remove one of the MCP servers that provides it in your "
                f"mcp.json."
            ),
            code="tool_prefix_conflict",
            detail=tool_name,
        )
    if re.search(r"\b(?:readtimeout|apitimeouterror)\b", low) or low.strip().rstrip(".") == "request timed out":
        return HumanizedError("LLM is taking too long to respond", "timeout")
    if "connection" in low and ("refused" in low or "timeout" in low or "timed out" in low):
        return HumanizedError(
            message=(
                "Couldn't reach a required service. Check that the model gateway and all "
                "configured MCP servers are running."
            ),
            code="service_unreachable",
            detail=None,
        )
    if "unhandled errors in a taskgroup" in low:
        return HumanizedError(
            _with_detail(
                "The model service is temporarily unavailable. "
                "Please try again in a moment.",
                detail,
            ),
            "service_unavailable",
            detail,
        )
    # Nothing recognized: no code, so the desktop shows this text as-is.
    return HumanizedError(msg or detail or "The request failed.", None, detail)


def humanize_error_text(
    error: str | None,
    *,
    status_code: int | None = None,
    error_body: Any | None = None,
    model_is_user_configured: bool = False,
) -> str:
    """English user-facing text for a failure. See :func:`humanize_error`."""
    return humanize_error(
        error,
        status_code=status_code,
        error_body=error_body,
        model_is_user_configured=model_is_user_configured,
    ).message


def _status_from_exception(exc: BaseException) -> int | None:
    try:
        from pydantic_ai.exceptions import ModelHTTPError

        if isinstance(exc, ModelHTTPError):
            return exc.status_code
    except Exception:  # pragma: no cover - defensive: pydantic_ai always present
        pass

    response = getattr(exc, "response", None)
    code = getattr(response, "status_code", None)
    if isinstance(code, int):
        return code

    if isinstance(exc, BaseExceptionGroup):
        for child in exc.exceptions:
            status = _status_from_exception(child)
            if status is not None:
                return status

    class_name = exc.__class__.__name__.lower()
    module_name = exc.__class__.__module__.lower()
    if "httpx" in module_name:
        if "timeout" in class_name:
            return 504
        if any(name in class_name for name in ("transport", "connect", "network")):
            return 503

    return None


def _body_from_exception(exc: BaseException) -> Any | None:
    """Return the structured error body of a ``ModelHTTPError``-like exception."""
    body = getattr(exc, "body", None)
    if isinstance(body, dict):
        return body
    if isinstance(exc, BaseExceptionGroup):
        for child in exc.exceptions:
            found = _body_from_exception(child)
            if found is not None:
                return found
    return None


def humanize_exception(exc: Exception) -> str:
    """Map an exception to user-facing text, extracting an HTTP status if present.

    Handles ``pydantic_ai.ModelHTTPError`` (``.status_code``/``.body``) and any
    ``httpx``-style error exposing ``.response.status_code`` (e.g.
    ``HTTPStatusError``) without importing those modules.
    """
    from pydantic_ai.exceptions import ModelHTTPError
    from cairnly_sdk.core.errors import find_exception

    exc = find_exception(exc, ModelHTTPError) or exc
    status = _status_from_exception(exc)
    return humanize_error_text(
        str(exc),
        status_code=status,
        error_body=_body_from_exception(exc),
    )
