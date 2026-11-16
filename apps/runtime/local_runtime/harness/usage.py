"""Helpers for normalizing model usage objects into runtime wire payloads."""

from __future__ import annotations

from typing import Any


def usage_payload_from_obj(usage: Any) -> dict[str, int] | None:
    """Normalize Pydantic/LiteLLM-style usage objects into the UI wire shape."""
    if usage is None:
        return None

    def _read(*names: str) -> int | None:
        for name in names:
            value = usage.get(name) if isinstance(usage, dict) else getattr(usage, name, None)
            if value is None:
                continue
            try:
                return int(value)
            except (TypeError, ValueError):
                continue
        return None

    input_tokens = _read("input_tokens", "prompt_tokens", "request_tokens")
    output_tokens = _read("output_tokens", "completion_tokens", "response_tokens")
    total_tokens = _read("total_tokens")
    if input_tokens is None and output_tokens is None and total_tokens is None:
        return None

    input_tokens = input_tokens or 0
    output_tokens = output_tokens or 0
    total_tokens = total_tokens if total_tokens is not None else input_tokens + output_tokens
    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "total_tokens": total_tokens,
        # Cache reads and writes are subsets of input, not extra consumption.
        "cache_read_tokens": _read("cache_read_tokens") or 0,
        "cache_write_tokens": _read("cache_write_tokens") or 0,
    }
