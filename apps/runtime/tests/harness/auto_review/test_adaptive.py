"""Countermands become durable rules."""

from __future__ import annotations

import json
from pathlib import Path

from local_runtime.harness.auto_review.adaptive import record_countermand
from local_runtime.harness.permissions import PermissionRule, load_permissions


def _rules(workspace: Path) -> list[dict]:
    return json.loads((workspace / ".cairnly" / "permissions.json").read_text())["rules"]


def test_countermand_persists_an_ask_rule(tmp_path: Path):
    evaluator = load_permissions(tmp_path)
    result = record_countermand(evaluator, "execute", {"command": "gh pr merge 42 --squash"})

    assert result.learned
    persisted = _rules(tmp_path)
    assert persisted[0]["action"] == "ask", "the new rule must beat any earlier allow"
    assert persisted[0]["tool"] == "execute"


def test_countermand_beats_an_existing_allow(tmp_path: Path):
    """The new rule must sit ahead of the old one, first-match-wins.

    Asserted with an *exact* allow pattern: whether a wildcard `allow` matches
    an execute command at all is the backend's semantics and has changed
    between versions, which is not what this test is about.
    """

    evaluator = load_permissions(tmp_path)
    evaluator.append_rule(
        PermissionRule(tool="execute", pattern="gh pr merge 42", action="allow")
    )
    assert evaluator.evaluate("execute", {"command": "gh pr merge 42"}) == "allow"

    record_countermand(
        evaluator,
        "execute",
        {"command": "gh pr merge 42"},
        scope_hint="gh pr merge 42",
    )
    assert evaluator.evaluate("execute", {"command": "gh pr merge 42"}) == "ask"
    assert _rules(tmp_path)[0]["action"] == "ask"


def test_countermand_is_ask_not_deny(tmp_path: Path):
    """"Not without me" is a request to be consulted, not to make it impossible."""

    evaluator = load_permissions(tmp_path)
    record_countermand(evaluator, "execute", {"command": "npm publish"})
    assert all(rule["action"] != "deny" for rule in _rules(tmp_path))


def test_scope_hint_pins_the_rule(tmp_path: Path):
    """A user objecting to one command must not start gating its whole family."""

    evaluator = load_permissions(tmp_path)
    record_countermand(
        evaluator,
        "execute",
        {"command": "git push --force origin feat/x"},
        scope_hint="git push --force*",
    )
    persisted = _rules(tmp_path)[0]
    assert persisted["pattern"] == "git push --force*"
    # The pinned rule must not reach an unrelated command.
    assert not PermissionRule(**persisted).matches("execute", "git status")


def test_no_evaluator_reports_instead_of_raising():
    result = record_countermand(None, "execute", {"command": "rm -rf x"})
    assert not result.learned
    assert result.message


def test_unwritable_store_reports_instead_of_raising(tmp_path: Path, monkeypatch):
    evaluator = load_permissions(tmp_path)

    def boom(_rule):
        raise OSError("read-only filesystem")

    monkeypatch.setattr(evaluator, "append_rule", boom)
    result = record_countermand(evaluator, "execute", {"command": "npm publish"})
    assert not result.learned


# --------------------------------------------------------------------------
# The countermand is reachable from the approval path
# --------------------------------------------------------------------------
def test_a_denial_under_auto_mode_is_recorded(tmp_path: Path):
    """The wiring, not the helper.

    ``record_countermand`` sat unreferenced for several commits — correct, fully
    tested, and called from nowhere. This asserts the path that reaches it: a
    user denying an approval while auto mode is on.
    """

    from local_runtime.harness.tools.approval import _record_auto_mode_countermands
    from pydantic_ai import DeferredToolRequests
    from pydantic_ai.messages import ToolCallPart
    from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage

    evaluator = load_permissions(tmp_path)
    evaluator.append_rule(
        PermissionRule(tool="execute", pattern="npm publish", action="allow")
    )

    call = ToolCallPart("execute", {"command": "npm publish"}, tool_call_id="c1")
    requests = DeferredToolRequests(approvals=[call])
    response = ApprovalResponseMessage(
        request_id="r1",
        decisions={"c1": ApprovalDecision(approved=False, persist=False)},
    )

    _record_auto_mode_countermands(requests, response, evaluator)
    assert _rules(tmp_path)[0]["action"] == "ask"
    assert evaluator.evaluate("execute", {"command": "npm publish"}) == "ask"


def test_an_approval_is_not_recorded_as_a_countermand(tmp_path: Path):
    from local_runtime.harness.tools.approval import _record_auto_mode_countermands
    from pydantic_ai import DeferredToolRequests
    from pydantic_ai.messages import ToolCallPart
    from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage

    evaluator = load_permissions(tmp_path)
    before = list(evaluator.rules)
    call = ToolCallPart("execute", {"command": "npm publish"}, tool_call_id="c1")
    _record_auto_mode_countermands(
        DeferredToolRequests(approvals=[call]),
        ApprovalResponseMessage(
            request_id="r1", decisions={"c1": ApprovalDecision(approved=True)}
        ),
        evaluator,
    )
    assert list(evaluator.rules) == before


def test_a_persisted_decision_is_left_to_the_sticky_path(tmp_path: Path):
    """``persist`` already writes a firm allow/deny; the user's explicit choice
    is not second-guessed with a softer rule on top."""

    from local_runtime.harness.tools.approval import _record_auto_mode_countermands
    from pydantic_ai import DeferredToolRequests
    from pydantic_ai.messages import ToolCallPart
    from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage

    evaluator = load_permissions(tmp_path)
    before = list(evaluator.rules)
    call = ToolCallPart("execute", {"command": "npm publish"}, tool_call_id="c1")
    _record_auto_mode_countermands(
        DeferredToolRequests(approvals=[call]),
        ApprovalResponseMessage(
            request_id="r1",
            decisions={"c1": ApprovalDecision(approved=False, persist=True)},
        ),
        evaluator,
    )
    assert list(evaluator.rules) == before
