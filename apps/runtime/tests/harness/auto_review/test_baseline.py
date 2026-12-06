"""Entering auto mode drops the broad allow rules.

The hole this closes: a user's `.cairnly/permissions.json` is written for a session
they are watching. `execute: npm run* → allow` is reasonable there. Carried
into an unattended run it means the classifier never sees those calls at all —
including a script the agent just wrote.
"""

from __future__ import annotations

import pytest
from local_runtime.harness.auto_review.baseline import (
    is_too_broad_for_auto_mode,
    narrow_for_auto_mode,
)
from local_runtime.harness.permissions import PermissionEvaluator, PermissionRule


def rule(pattern: str, action: str = "allow", tool: str = "execute") -> PermissionRule:
    return PermissionRule(tool=tool, pattern=pattern, action=action)


@pytest.mark.parametrize(
    "pattern",
    [
        "*",
        "bash*",
        "sh -c *",
        "python*",
        "python3 -c *",
        "node*",
        "npx*",
        "ruby*",
        "uv run*",
        "sudo*",
        "xargs*",
        "npm run*",
        "npm*",
        "pnpm exec*",
        "yarn dlx*",
        "make*",
        "just*",
        "cargo run*",
        "go run*",
        "poetry run*",
        "git*",
        "docker*",
    ],
)
def test_broad_allows_do_not_survive(pattern):
    assert is_too_broad_for_auto_mode(rule(pattern)) is not None


@pytest.mark.parametrize(
    "pattern",
    [
        "ruff format*",
        "ruff check --fix*",
        "prettier --write*",
        "npm ci",
        "npm install",
        "pytest*",
        "git status*",
        "git diff*",
        "go build*",
        "cargo build*",
        "docker build*",
        "tsc --noEmit",
    ],
)
def test_narrow_allows_carry_over(pattern):
    assert is_too_broad_for_auto_mode(rule(pattern)) is None


@pytest.mark.parametrize("action", ["deny", "ask"])
@pytest.mark.parametrize("pattern", ["*", "bash*", "npm run*"])
def test_narrowing_only_ever_removes_allows(action, pattern):
    """It may make the session stricter. It may never make it looser."""

    assert is_too_broad_for_auto_mode(rule(pattern, action=action)) is None


def test_non_shell_tools_are_left_alone():
    """A broad `read_file: *` does not execute anything."""

    assert is_too_broad_for_auto_mode(rule("*", tool="read_file")) is None


def test_narrowing_returns_a_copy_and_reports_what_it_dropped():
    original = PermissionEvaluator(
        rules=[
            rule("npm run*"),
            rule("ruff format*"),
            rule("rm *", action="deny"),
        ],
        workspace_root="/tmp/ws",
    )
    narrowed, dropped = narrow_for_auto_mode(original)

    assert [d.rule.pattern for d in dropped] == ["npm run*"]
    assert [r.pattern for r in narrowed.rules] == ["ruff format*", "rm *"]
    # The user's evaluator is untouched — leaving auto mode needs no cleanup.
    assert len(original.rules) == 3
    assert narrowed is not original


def test_nothing_to_drop_returns_the_same_evaluator():
    original = PermissionEvaluator(rules=[rule("ruff format*")], workspace_root="/tmp/ws")
    narrowed, dropped = narrow_for_auto_mode(original)
    assert narrowed is original
    assert dropped == []


def test_narrowing_preserves_the_read_only_projection():
    original = PermissionEvaluator(
        rules=[rule("bash*")], workspace_root="/tmp/ws", read_only_execute=True
    )
    narrowed, _ = narrow_for_auto_mode(original)
    assert narrowed.read_only_execute is True
    assert narrowed.workspace_root == original.workspace_root


def test_none_evaluator_is_fine():
    assert narrow_for_auto_mode(None) == (None, [])


def test_a_dropped_rule_stops_auto_approving():
    """The point of the whole module: after narrowing, the call reaches the
    classifier instead of running unseen.

    Uses an exact pattern so the assertion is about *narrowing*, not about how
    a given backend version resolves a wildcard `allow` for execute — that has
    changed between versions and is not this module's contract.
    """

    original = PermissionEvaluator(
        rules=[rule("npm run deploy")], workspace_root="/tmp/ws"
    )
    assert original.evaluate("execute", {"command": "npm run deploy"}) == "allow"

    narrowed, dropped = narrow_for_auto_mode(original)
    assert [d.rule.pattern for d in dropped] == ["npm run deploy"]
    assert narrowed.evaluate("execute", {"command": "npm run deploy"}) != "allow"
