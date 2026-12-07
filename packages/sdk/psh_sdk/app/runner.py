"""``--check-config`` runner.

Replaces the per-service ``if "--check-config" in sys.argv: sys.exit(...)``
boilerplate.
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from typing import Any

CHECK_CONFIG_FLAG = "--check-config"


def run_check_config(get_settings: Callable[[], Any]) -> int:
    """Validate settings; return exit code.

    The loader is called twice: once after ``cache_clear()`` to force a fresh
    load, and the result is reported. Validator errors (pydantic) bubble up.
    """
    cache_clear = getattr(get_settings, "cache_clear", None)
    if callable(cache_clear):
        cache_clear()
    try:
        settings = get_settings()
    except Exception as exc:  # noqa: BLE001 - surface validator errors
        print(f"config validation failed: {exc}", file=sys.stderr)
        return 1
    env = getattr(settings, "environment", "<unknown>")
    print(f"config OK (environment={env})")
    return 0


def maybe_check_config_and_exit(
    get_settings: Callable[[], Any],
    *,
    argv: list[str] | None = None,
) -> None:
    """If ``--check-config`` is in argv, run the check and ``sys.exit``.

    Call this near the top of ``main.py`` before importing modules with heavy
    side effects.
    """
    args = argv if argv is not None else sys.argv
    if CHECK_CONFIG_FLAG in args:
        sys.exit(run_check_config(get_settings))


__all__ = ["CHECK_CONFIG_FLAG", "maybe_check_config_and_exit", "run_check_config"]
