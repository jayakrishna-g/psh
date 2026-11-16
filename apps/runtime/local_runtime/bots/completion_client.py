"""Compatibility exports for the completion-provider adapter."""

from local_runtime.bots.adapters.completions_client import completion_texts
from local_runtime.bots.streaming import (
    MAX_FRAME_BYTES,
    MAX_REPLY_CHARS,
    MAX_STREAM_BYTES,
    _protocol,
    _sse_data,
)

__all__ = [
    "completion_texts",
    "MAX_FRAME_BYTES",
    "MAX_REPLY_CHARS",
    "MAX_STREAM_BYTES",
    "_protocol",
    "_sse_data",
]
