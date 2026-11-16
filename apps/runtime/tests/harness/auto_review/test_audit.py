"""The record of what ran unattended."""

from __future__ import annotations

from local_runtime.harness.auto_review.audit import AutoReviewLog
from local_runtime.harness.auto_review.reviewer import ReviewOutcome


def outcome(allowed: bool) -> ReviewOutcome:
    return ReviewOutcome(
        blocked=not allowed,
        reason="because",
        category="routine",
        decided_by="fast-filter",
        prompt_version="seed-1",
    )


def test_both_halves_are_recorded():
    log = AutoReviewLog()
    log.record("execute", {"command": "pytest"}, outcome(True))
    log.record("execute", {"command": "rm -rf x"}, outcome(False))

    summary = log.summary()
    assert summary["total"] == 2
    assert summary["allowed"] == 1
    assert summary["blocked"] == 1
    assert len(log.allowed()) == 1
    assert len(log.blocked()) == 1


def test_secrets_never_land_in_the_log():
    """The log is rendered in the UI and pasted into bug reports."""

    log = AutoReviewLog()
    log.record("mcp__deploy", {"api_key": "sk-live-123", "env": "staging"}, outcome(True))
    assert log.records[0].args == {"api_key": "[redacted]", "env": "staging"}


def test_the_log_is_bounded():
    log = AutoReviewLog(max_records=5)
    for i in range(50):
        log.record("execute", {"command": f"cmd {i}"}, outcome(True))
    assert len(log.records) == 5
    assert log.records[-1].args["command"] == "cmd 49"


def test_records_carry_the_deciding_layer_and_prompt_version():
    log = AutoReviewLog()
    log.record("execute", {"command": "pytest"}, outcome(True))
    record = log.records[0].to_dict()
    assert record["decidedBy"] == "fast-filter"
    assert record["promptVersion"] == "seed-1"
    assert record["at"].endswith("+00:00")


def test_a_blocked_action_is_recorded_as_not_allowed():
    """Auto mode converts visible decisions into invisible ones; the log is
    what keeps that trade honest, so blocks must be visible too."""

    log = AutoReviewLog()
    log.record("execute", {"command": "npm publish"}, outcome(False))
    assert log.records[0].allowed is False
    assert log.records[0].to_dict()["allowed"] is False
