"""Read pydantic-ai model profiles in either shape.

pydantic-ai 1.x profiles are dataclasses (attribute access); v2 makes them
``TypedDict``s (key access, an absent key meaning the documented default).
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any


def profile_value(profile: Any, name: str, default: Any = None) -> Any:
    """The ``name`` field of a model profile, or ``default`` when it is unset."""
    if isinstance(profile, Mapping):
        return profile.get(name, default)
    return getattr(profile, name, default)
