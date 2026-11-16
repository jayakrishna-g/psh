"""Conservative context-overflow recognition for gateway and direct providers."""

from __future__ import annotations

import json
import re
from typing import Any

# Keep the input-overflow vocabulary aligned with llm-proxy. Runtime also
# needs it for direct providers and older gateways that return generic errors;
# user-configured providers never pass through llm-proxy, so wording seen only
# from them lives here alone.
_CONTEXT_OVERFLOW_MESSAGE = re.compile(
    # Explicit input/prompt overflow, including providers without token counts.
    r"\b(?:input|prompt)(?:\s+(?:token count|length))?\s+"
    r"(?:(?:is\s+)?too long\b|exceeds?\s+(?:the\s+)?(?:model['’]s?\s+)?"
    r"(?:(?:maximum\s+)?(?:model\s+)?context\s+(?:length|window)\b|"
    r"maximum\s+(?:(?:allowed\s+)?(?:number of\s+)?)?tokens?\b))"
    # Providers that put the actual token count immediately after 'input'.
    r"|\binput\s*\([\d,]+\s+tokens\)\s+is longer than the model['’]s context length"
    # Direct context-limit diagnostics; do not match output/max_tokens subjects.
    r"|\b(?:maximum\s+)?context\s+(?:length|window)\s+(?:(?:has been|is)\s+)?exceeded\b"
    r"|(?:^|:\s*)context_length_exceeded[.!]?\s*$"
    # OpenAI-style budget diagnostics must explicitly mention prompt/messages.
    r"|maximum context length is\s+[\d,]+\s+tokens\.\s*However,\s*"
    r"you requested\b.*?(?:your prompt contains|in (?:your |the )?(?:prompt|messages))"
    # Providers that state only the accepted input size, e.g. "Range of input
    # length should be [1, 983616]". A numeric bound is required, so "prompt
    # length must be a positive integer" stays a plain bad request.
    r"|\b(?:input|prompt)(?:\s+token)?\s+length\s+(?:should|must)\s+be\s*"
    r"(?:\[\s*\d[\d,]*\s*,\s*\d[\d,]*\s*\]|between\s+\d[\d,]*\s+and\s+\d"
    r"|(?:<=?|at most|less than(?:\s+or equal to)?|no (?:more|greater) than)\s*\d)",
    re.IGNORECASE | re.DOTALL,
)


_GENERIC_REQUEST_ERRORS = frozenset({
    "invalid_request_error", "bad_request", "bad_request_error", "invalid_argument",
})


def _decode_sse_error(body: str) -> Any:
    """Recover the JSON error from a body sent as an SSE ``data:`` frame.

    Some OpenAI-compatible providers reject a streaming request with an HTTP
    error whose body is an SSE frame. The openai SDK cannot parse that as
    JSON, so ``ModelHTTPError.body`` is raw text.
    """
    for line in body.splitlines():
        line = line.strip()
        if line.startswith("data:"):
            try:
                decoded = json.loads(line.removeprefix("data:"))
            except ValueError:
                return body
            return decoded if isinstance(decoded, dict) else body
    return body


def is_context_overflow_error(body: Any, *, status: Any, error: str) -> bool:
    """Prefer explicit provider codes; inspect only diagnostic text as fallback.

    Do not stringify arbitrary error bodies: they can include echoed prompts,
    request parameters, or tool output containing unrelated limit language.
    """
    if isinstance(body, str):
        body = _decode_sse_error(body)
    detail = body.get("error", body) if isinstance(body, dict) else body
    if isinstance(detail, dict):
        kind = detail.get("type")
        code = detail.get("code")
        # A specific error type takes priority over a generic message or code.
        if isinstance(kind, str) and kind and kind not in _GENERIC_REQUEST_ERRORS:
            return kind == "context_length_exceeded"
        if code == "context_length_exceeded":
            return True
        text = detail.get("message")
    elif isinstance(detail, str):
        text = detail
    else:
        text = error if body is None else None

    # Auth, quota/rate limits and server failures must retain their own policy.
    # Missing status is allowed for text-only provider/transport adapters.
    return (
        status in (None, 400, 413, 422)
        and isinstance(text, str)
        and bool(_CONTEXT_OVERFLOW_MESSAGE.search(text))
    )
