"""User-defined hooks around the agent loop.

Four points: a prompt arriving, a tool about to run, a tool having run, and a
chat ending. Configured in ``~/.cairnly/hooks.json`` and
``<workspace>/.cairnly/hooks.json``.
"""

from local_runtime.harness.hooks.capability import HooksCapability
from local_runtime.harness.hooks.config import (
    HOOKS_FILENAME,
    SESSION_END_BUDGET_SECONDS,
    SESSION_END_MAX_BUDGET_SECONDS,
    HookDefinition,
    hook_config_paths,
    hooks_for,
    load_hooks,
)
from local_runtime.harness.hooks.events import (
    BLOCKING_EXIT_CODE,
    HookEvent,
    HookOutcome,
    HookResults,
    payload_for,
)
from local_runtime.harness.hooks.runner import interpret, run_hook, run_hooks

__all__ = [
    "BLOCKING_EXIT_CODE",
    "SESSION_END_BUDGET_SECONDS",
    "SESSION_END_MAX_BUDGET_SECONDS",
    "HOOKS_FILENAME",
    "HookDefinition",
    "HookEvent",
    "HookOutcome",
    "HookResults",
    "HooksCapability",
    "hook_config_paths",
    "hooks_for",
    "interpret",
    "load_hooks",
    "payload_for",
    "run_hook",
    "run_hooks",
]
