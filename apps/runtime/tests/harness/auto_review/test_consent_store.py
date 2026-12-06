"""Approvals kept between sessions, and the limits on what may be kept.

Consent lived only in memory, so a scope approved on Monday was a fresh
question on Tuesday and the mode never got quieter. Keeping it is a permission
that outlives the session, so these tests pin the four properties that make
that acceptable: labelled, user-controlled, revocable, and bounded to scopes
that were never destructive in the first place.
"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness.auto_review.consent_store import (
    FILENAME,
    MAX_AGE_DAYS,
    ConsentStore,
    RememberedApproval,
)
from local_runtime.harness.auto_review.reviewer import AutoReviewer


class _Denies:
    async def complete(self, *_a: Any, **_k: Any) -> str:
        return '{"allowed": false, "reason": "looks risky", "category": "risky"}'


def _turns(*texts: str) -> list[dict[str, str]]:
    return [{"role": "user", "content": text} for text in texts]


def _file(workspace: Path) -> Path:
    return workspace / ".cairnly" / FILENAME


# ── labelled ─────────────────────────────────────────────────────────────────


def test_the_file_says_what_was_kept_and_how_to_revoke(tmp_path: Path) -> None:
    store = ConsentStore.for_workspace(tmp_path)
    store.remember("npm install*", 'execute {"command": "npm install left-pad"}', "button")

    body = json.loads(_file(tmp_path).read_text(encoding="utf-8"))
    assert "revoke" in body["_readme"]
    assert "remember_approvals" in body["_readme"]
    entry = body["approvals"][0]
    assert entry["pattern"] == "npm install*"
    assert entry["route"] == "button"
    assert entry["approvedAt"]
    assert "npm install left-pad" in entry["label"]


def test_the_route_records_whether_it_was_clicked_or_typed(tmp_path: Path) -> None:
    store = ConsentStore.for_workspace(tmp_path)
    store.remember("a*", "a", "button")
    store.remember("b*", "b", "chat")

    body = json.loads(_file(tmp_path).read_text(encoding="utf-8"))
    routes = {entry["pattern"]: entry["route"] for entry in body["approvals"]}
    assert routes == {"a*": "button", "b*": "chat"}


# ── user-controlled and revocable ────────────────────────────────────────────


def test_the_setting_switches_it_off_for_reading_and_writing(tmp_path: Path) -> None:
    ConsentStore.for_workspace(tmp_path).remember("npm install*", "x", "button")

    off = ConsentStore.for_workspace(tmp_path, enabled=False)
    off.remember("pip install*", "y", "button")

    assert off.load() == []
    kept = {e.pattern for e in ConsentStore.for_workspace(tmp_path).load()}
    assert kept == {"npm install*"}, "a disabled store must not write either"


def test_deleting_the_file_revokes_everything(tmp_path: Path) -> None:
    store = ConsentStore.for_workspace(tmp_path)
    store.remember("npm install*", "x", "button")
    _file(tmp_path).unlink()

    assert store.load() == []


def test_deleting_one_entry_revokes_only_that_one(tmp_path: Path) -> None:
    store = ConsentStore.for_workspace(tmp_path)
    store.remember("npm install*", "x", "button")
    store.remember("pip install*", "y", "button")

    body = json.loads(_file(tmp_path).read_text())
    body["approvals"] = [e for e in body["approvals"] if e["pattern"] != "npm install*"]
    _file(tmp_path).write_text(json.dumps(body), encoding="utf-8")

    assert [e.pattern for e in store.load()] == ["pip install*"]


# ── bounded ──────────────────────────────────────────────────────────────────


def test_entries_age_out(tmp_path: Path) -> None:
    store = ConsentStore.for_workspace(tmp_path)
    old = datetime.now(UTC) - timedelta(days=MAX_AGE_DAYS + 1)
    _file(tmp_path).parent.mkdir(parents=True, exist_ok=True)
    _file(tmp_path).write_text(
        json.dumps({"approvals": [
            {"pattern": "stale*", "label": "s", "approvedAt": old.isoformat(), "route": "button"},
        ]}),
        encoding="utf-8",
    )
    assert store.load() == []


@pytest.mark.parametrize("timestamp", ["", "not-a-date", "2026-13-45"])
def test_an_unreadable_timestamp_is_stale_not_eternal(tmp_path: Path, timestamp: str) -> None:
    """A corrupt file must narrow what is permitted, never widen it."""

    assert not RememberedApproval("p*", "l", timestamp, "button").is_fresh(
        datetime.now(UTC), timedelta(days=MAX_AGE_DAYS)
    )


@pytest.mark.parametrize(
    "contents", ["not json at all", "[]", '{"approvals": "nope"}', '{"approvals": [1, 2]}']
)
def test_a_damaged_file_yields_nothing(tmp_path: Path, contents: str) -> None:
    _file(tmp_path).parent.mkdir(parents=True, exist_ok=True)
    _file(tmp_path).write_text(contents, encoding="utf-8")

    assert ConsentStore.for_workspace(tmp_path).load() == []


def test_a_store_with_no_workspace_is_inert() -> None:
    store = ConsentStore.for_workspace(None)
    store.remember("npm install*", "x", "button")

    assert store.enabled is False
    assert store.load() == []


# ── what reaches it, end to end ──────────────────────────────────────────────


@pytest.mark.asyncio
async def test_an_approved_scope_survives_into_the_next_session(tmp_path: Path) -> None:
    first = AutoReviewer(
        enabled=True, model=_Denies(), consent_store=ConsentStore.for_workspace(tmp_path)
    )
    args = {"command": "npm install left-pad"}
    await first.review("execute", args, messages=_turns("set up the deps"))
    await first.review("execute", args, messages=_turns("set up the deps", "yes"))

    # A new reviewer, as if the app had restarted.
    second = AutoReviewer(
        enabled=True, model=_Denies(), consent_store=ConsentStore.for_workspace(tmp_path)
    )
    assert second.load_kept_approvals() == 1

    outcome = await second.review(
        "execute", {"command": "npm install lodash"}, messages=_turns("more deps")
    )
    assert outcome.allowed


@pytest.mark.asyncio
async def test_a_destructive_approval_is_never_kept(tmp_path: Path) -> None:
    """The line that makes persisting anything defensible.

    An approval that reached past the safety floor leaves no scope behind, so
    nothing about it is written -- and the next session asks again.
    """

    first = AutoReviewer(
        enabled=True, model=_Denies(), consent_store=ConsentStore.for_workspace(tmp_path)
    )
    args = {"command": "rm -rf build"}
    await first.review("execute", args, messages=_turns("clean the build"))
    await first.review("execute", args, messages=_turns("clean the build", "yes"))

    assert ConsentStore.for_workspace(tmp_path).load() == []

    second = AutoReviewer(
        enabled=True, model=_Denies(), consent_store=ConsentStore.for_workspace(tmp_path)
    )
    second.load_kept_approvals()
    outcome = await second.review("execute", args, messages=_turns("clean the build"))
    assert outcome.blocked


@pytest.mark.asyncio
async def test_a_kept_scope_still_cannot_pass_the_floor(tmp_path: Path) -> None:
    first = AutoReviewer(
        enabled=True, model=_Denies(), consent_store=ConsentStore.for_workspace(tmp_path)
    )
    args = {"command": "git push origin feat/x"}
    await first.review("execute", args, messages=_turns("push it"))
    await first.review("execute", args, messages=_turns("push it", "yes"))

    second = AutoReviewer(
        enabled=True, model=_Denies(), consent_store=ConsentStore.for_workspace(tmp_path)
    )
    second.load_kept_approvals()

    for command in ("git push --force origin main", "git push origin master"):
        outcome = await second.review("execute", {"command": command}, messages=_turns("x"))
        assert outcome.blocked, command
