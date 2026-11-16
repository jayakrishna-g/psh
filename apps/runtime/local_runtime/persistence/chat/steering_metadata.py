"""Steering provenance stored on persisted model requests."""

from __future__ import annotations

from typing import Any


def metadata_steering_entries(metadata: Any) -> list[dict[str, Any]]:
    """The ``runtime_steering`` entries of one request's metadata.

    A steered request carries one entry; adjacent requests merged into one
    carry a list of them.
    """
    value = metadata.get("runtime_steering") if isinstance(metadata, dict) else None
    entries = value if isinstance(value, list) else [value]
    return [entry for entry in entries if isinstance(entry, dict)]
