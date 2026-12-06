"""Version helpers for the local runtime package."""

from __future__ import annotations

from functools import lru_cache
from importlib.metadata import PackageNotFoundError, version

from local_runtime.release_versions import normalize_public_release_version

# Bump whenever the Desktop/runtime wire contract changes incompatibly. Keep in
# sync with REQUIRED_RUNTIME_API_VERSION in runtime-bindings.
RUNTIME_API_VERSION = 3


@lru_cache(maxsize=1)
def get_runtime_version() -> str:
    """Return the installed runtime package version."""
    try:
        return normalize_public_release_version(version("cairnly-local-runtime"))
    except PackageNotFoundError:
        return "0.1.0"
