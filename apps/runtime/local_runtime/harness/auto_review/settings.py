"""Auto-mode configuration: ``<workspace>/.cairnly/auto-review.json``.

Sits beside ``permissions.json`` because it is the same kind of thing — a
checked-in, human-editable statement of what this project trusts — and because
a user looking for "where do I widen this" will look there.

Every field is optional and every parse failure falls back to the default,
which is the narrow one: workspace only, nothing else trusted. A corrupt
config must not silently widen the boundary.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from local_runtime.harness.auto_review.policy import TrustBoundary

logger = logging.getLogger(__name__)

__all__ = ["AutoReviewSettings", "load_auto_review_settings", "CONFIG_FILENAME"]

CONFIG_FILENAME = "auto-review.json"
PROMPT_FILENAME = "auto-review-prompt.json"

_DEFAULT_PROTECTED = frozenset({"main", "master", "release", "production"})


@dataclass(frozen=True)
class AutoReviewSettings:
    """Everything auto mode reads from disk."""

    # Off unless the caller turns it on. The config file describes *how* auto
    # mode behaves when enabled; enabling it is a per-session user choice, not
    # a property of the checkout.
    allowed_hosts: frozenset[str] = field(default_factory=frozenset)
    allowed_git_remotes: frozenset[str] = field(default_factory=frozenset)
    protected_branches: frozenset[str] = field(default_factory=lambda: _DEFAULT_PROTECTED)
    max_consecutive_denials: int = 3
    max_total_denials: int = 20
    # Honour an MCP server's own ``readOnlyHint`` and skip the classifier for
    # those tools. Set false to review every external tool regardless of what
    # its server claims — stricter, and considerably slower on tool-heavy work.
    trust_mcp_read_only_hint: bool = True
    # Keep approved scopes across sessions, in
    # ``<workspace>/.cairnly/auto-review-consent.json``. Only scopes are kept --
    # they are checked after the safety floor, so a remembered one can skip the
    # review model but never a destructive action. Set false to make every
    # session start from nothing.
    remember_approvals: bool = True
    # Run a command that cannot reach outside the workspace without reviewing
    # it. On, because asking about `npm test` and `rm -rf build` is the thing
    # people actually complained about and version control is the real safety
    # property for work inside a project. Set false to review those too --
    # stricter, and one model call per command. Reads of a credential file are
    # reviewed either way (see ``stays_inside_workspace``).
    trust_workspace_commands: bool = True

    def boundary(self, workspace_root: Path | None) -> TrustBoundary:
        return TrustBoundary(
            workspace_root=workspace_root,
            allowed_hosts=self.allowed_hosts,
            allowed_git_remotes=self.allowed_git_remotes,
            protected_branches=self.protected_branches,
            trust_workspace_commands=self.trust_workspace_commands,
        )


def _string_set(value: Any, fallback: frozenset[str]) -> frozenset[str]:
    if not isinstance(value, list):
        return fallback
    items = {str(item).strip().lower() for item in value if str(item).strip()}
    return frozenset(items) if items else fallback


def _positive_int(value: Any, fallback: int) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else fallback


def load_auto_review_settings(workspace_root: Path | None) -> AutoReviewSettings:
    """Read the project config, falling back to the narrow default."""

    if workspace_root is None:
        return AutoReviewSettings()
    path = Path(workspace_root) / ".cairnly" / CONFIG_FILENAME
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return AutoReviewSettings()
    except (OSError, json.JSONDecodeError):
        logger.warning("ignoring unreadable %s; using default trust boundary", path)
        return AutoReviewSettings()
    if not isinstance(data, dict):
        return AutoReviewSettings()

    defaults = AutoReviewSettings()
    return AutoReviewSettings(
        allowed_hosts=_string_set(data.get("allowed_hosts"), defaults.allowed_hosts),
        allowed_git_remotes=_string_set(
            data.get("allowed_git_remotes"), defaults.allowed_git_remotes
        ),
        protected_branches=_string_set(
            data.get("protected_branches"), defaults.protected_branches
        ),
        max_consecutive_denials=_positive_int(
            data.get("max_consecutive_denials"), defaults.max_consecutive_denials
        ),
        max_total_denials=_positive_int(
            data.get("max_total_denials"), defaults.max_total_denials
        ),
        # Only an explicit `false` turns it off; a malformed value keeps the
        # default rather than silently changing review behaviour.
        trust_mcp_read_only_hint=(
            False if data.get("trust_mcp_read_only_hint") is False else True
        ),
        # Same shape: only an explicit `false` switches off keeping approvals.
        remember_approvals=(False if data.get("remember_approvals") is False else True),
        # And again: a project asks for the stricter behaviour explicitly.
        trust_workspace_commands=(
            False if data.get("trust_workspace_commands") is False else True
        ),
    )


def prompt_search_paths(workspace_root: Path | None) -> list[Path]:
    """Where an optimized prompt may live: project first, then the user's."""

    paths: list[Path] = []
    if workspace_root is not None:
        paths.append(Path(workspace_root) / ".cairnly" / PROMPT_FILENAME)
    paths.append(Path("~/.cairnly").expanduser() / PROMPT_FILENAME)
    return paths
