"""``PlanCapability`` tools — write_plan / read_active_plan / list_plans."""

from __future__ import annotations

from pathlib import Path

from local_runtime.chat.stream.stream import ChatStream, TurnOutcome
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.harness.capabilities.plan.capability import PlanCapability
from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore


class _capture_plan_saved:
    """Bind a per-turn ChatStream and collect ``plan_saved`` payloads.

    Plan events now publish into the turn stream (turn_context) instead of the
    removed plan-emitter contextvar; the critical subscriber + aclose ensure all
    events are drained before the post-``async with`` assertions.
    """

    def __init__(self, captured: list[dict]) -> None:
        self._captured = captured
        self._stream = ChatStream(chat_id="test", maxsize=64)
        self._token = None

    async def __aenter__(self) -> _capture_plan_saved:
        async def _record(event) -> None:
            wire = event.to_wire()
            wire.pop("type", None)
            self._captured.append(wire)

        self._stream.subscribe(_record, critical=True)
        self._token = bind_turn_stream(self._stream)
        return self

    async def __aexit__(self, *exc) -> None:
        if self._token is not None:
            reset_turn_stream(self._token)
        await self._stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)


def _make_capability(
    tmp_path: Path,
    *,
    expose_writer: bool,
) -> tuple[PlanCapability, ChatMetaStore, PlanStore]:
    meta_store = ChatMetaStore(data_root=tmp_path)
    meta_store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    plan_store = PlanStore(tmp_path)
    cap = PlanCapability(
        workspace_id="ws_1",
        chat_id="chat_a",
        plan_store=plan_store,
        meta_store=meta_store,
        expose_writer=expose_writer,
    )
    return cap, meta_store, plan_store


def test_plan_mode_advertises_write_and_edit_plan(tmp_path: Path) -> None:
    cap, _, _ = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    names = {t.name for t in toolset.tools.values()}
    assert names == {"read_active_plan", "list_plans", "write_plan", "edit_plan"}


def test_edit_mode_does_not_advertise_write_or_edit_plan(tmp_path: Path) -> None:
    cap, _, _ = _make_capability(tmp_path, expose_writer=False)
    toolset = cap.get_toolset()
    assert toolset is not None
    names = {t.name for t in toolset.tools.values()}
    assert "write_plan" not in names
    assert "edit_plan" not in names
    assert {"read_active_plan", "list_plans"} <= names


async def test_write_plan_persists_and_marks_active(tmp_path: Path) -> None:
    cap, meta_store, plan_store = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    write_fn = toolset.tools["write_plan"].function
    out = await _maybe_await(
        write_fn(name="Refactor cache", content="Step 1.\nStep 2.")
    )
    assert "refactor_cache" in out

    meta = meta_store.load(workspace_id="ws_1", chat_id="chat_a")
    assert meta.active_plan == "refactor_cache"
    plan = plan_store.read(
        workspace_id="ws_1", chat_id="chat_a", slug="refactor_cache"
    )
    assert plan is not None
    assert "Step 1." in plan.content


async def test_read_active_plan_returns_notice_when_empty(tmp_path: Path) -> None:
    cap, _, _ = _make_capability(tmp_path, expose_writer=False)
    toolset = cap.get_toolset()
    assert toolset is not None
    read_fn = toolset.tools["read_active_plan"].function
    out = await _maybe_await(read_fn())
    assert "no active plan" in out.lower()


async def test_read_active_plan_after_write(tmp_path: Path) -> None:
    cap, meta_store, plan_store = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    write_fn = toolset.tools["write_plan"].function
    read_fn = toolset.tools["read_active_plan"].function
    await _maybe_await(write_fn(name="Plan X", content="content of plan x"))
    out = await _maybe_await(read_fn())
    assert "content of plan x" in out


async def test_list_plans_marks_active_with_asterisk(tmp_path: Path) -> None:
    cap, _, _ = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    write_fn = toolset.tools["write_plan"].function
    list_fn = toolset.tools["list_plans"].function
    await _maybe_await(write_fn(name="Plan A", content="a"))
    await _maybe_await(write_fn(name="Plan B", content="b"))  # B becomes active
    out = await _maybe_await(list_fn())
    # "* plan_b" and "  plan_a"
    lines = out.splitlines()
    assert any(line.startswith("* ") and "plan_b" in line for line in lines)
    assert any(line.startswith("  ") and "plan_a" in line for line in lines)


async def test_write_plan_emits_plan_saved_event(tmp_path: Path) -> None:
    """``write_plan`` publishes a ``plan_saved`` event into the turn stream."""
    captured: list[dict] = []

    cap, _, _ = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    write_fn = toolset.tools["write_plan"].function

    async with _capture_plan_saved(captured):
        await _maybe_await(write_fn(name="Refactor", content="step 1"))

    assert len(captured) == 1
    assert captured[0]["plan_slug"] == "refactor"
    assert captured[0]["plan_name"] == "Refactor"
    assert captured[0]["is_active"] is True
    assert "step 1" in captured[0]["content"]


async def test_edit_plan_revises_active_plan(tmp_path: Path) -> None:
    """``write_plan`` stub then ``edit_plan`` to fill — final content
    should reflect the edits."""
    cap, meta_store, plan_store = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    write_fn = toolset.tools["write_plan"].function
    edit_fn = toolset.tools["edit_plan"].function

    await _maybe_await(write_fn(name="Refactor", content="# Refactor\n\n## Outline\n- Why\n- How\n"))
    out = await _maybe_await(
        edit_fn(
            slug="refactor",
            old_string="- Why\n",
            new_string="- Why\n\n## Why\nbecause it's slow.\n",
        )
    )
    assert "Edited" in out

    plan = plan_store.read(workspace_id="ws_1", chat_id="chat_a", slug="refactor")
    assert plan is not None
    assert "## Why\nbecause it's slow." in plan.content
    assert "## Outline" in plan.content


async def test_edit_plan_returns_error_for_unknown_slug(tmp_path: Path) -> None:
    cap, _, _ = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    edit_fn = toolset.tools["edit_plan"].function
    out = await _maybe_await(
        edit_fn(slug="ghost", old_string="x", new_string="y")
    )
    assert "ghost" in out


async def test_edit_plan_emits_plan_saved(tmp_path: Path) -> None:
    """edit_plan re-emits plan_saved so the renderer can refresh plan state."""
    captured: list[dict] = []

    cap, _, _ = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    write_fn = toolset.tools["write_plan"].function
    edit_fn = toolset.tools["edit_plan"].function

    async with _capture_plan_saved(captured):
        await _maybe_await(write_fn(name="P", content="aaa"))
        await _maybe_await(edit_fn(slug="p", old_string="aaa", new_string="bbb"))

    # write_plan then edit_plan each emit plan_saved; the edit is last and
    # reflects the revised content. (Events drain async, so assert on the
    # sequence rather than a mid-block clear.)
    assert len(captured) == 2
    assert captured[-1]["plan_slug"] == "p"
    assert "bbb" in captured[-1]["content"]


async def test_write_plan_stub_then_edit_pattern(tmp_path: Path) -> None:
    """A stub-then-edit flow gives the same final content as a single
    big write_plan would have, but with small per-call args."""
    cap, _, plan_store = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    write_fn = toolset.tools["write_plan"].function
    edit_fn = toolset.tools["edit_plan"].function

    out = await _maybe_await(write_fn(name="Big", content=""))
    # Empty stub returns the stub-confirmation message.
    assert "Stub plan" in out

    await _maybe_await(
        edit_fn(slug="big", old_string="# Big\n", new_string="# Big\n\n## Section A\nA body.\n")
    )
    await _maybe_await(
        edit_fn(slug="big", old_string="A body.\n", new_string="A body.\n\n## Section B\nB body.\n")
    )

    plan = plan_store.read(workspace_id="ws_1", chat_id="chat_a", slug="big")
    assert plan is not None
    assert "## Section A" in plan.content
    assert "A body." in plan.content
    assert "## Section B" in plan.content
    assert "B body." in plan.content


async def test_write_plan_no_emitter_is_graceful_noop(tmp_path: Path) -> None:
    """No emitter bound → write_plan still persists; emit is a no-op."""
    cap, meta_store, plan_store = _make_capability(tmp_path, expose_writer=True)
    toolset = cap.get_toolset()
    assert toolset is not None
    write_fn = toolset.tools["write_plan"].function
    out = await _maybe_await(write_fn(name="Plan Z", content="z"))
    assert "plan_z" in out
    assert plan_store.read(workspace_id="ws_1", chat_id="chat_a", slug="plan_z") is not None


async def _maybe_await(value):
    if hasattr(value, "__await__"):
        return await value
    return value
