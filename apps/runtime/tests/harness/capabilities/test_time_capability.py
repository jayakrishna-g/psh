"""Tests for the standalone TimeCapability (the current_time tool)."""

from __future__ import annotations

from local_runtime.harness.capabilities.time.capability import (
    _CURRENT_TIME_TOOL_DESCRIPTION,
    CURRENT_TIME_TOOL_NAME,
    TimeCapability,
    _now_context,
)


def _tool_fn(toolset: object, name: str):
    """Resolve a named tool's callable from a toolset."""
    tools = getattr(toolset, "tools", None)
    if isinstance(tools, dict):
        tool = tools[name]
    else:
        tool = next(t for t in tools if getattr(t, "name", None) == name)
    return getattr(tool, "function", None) or tool


def test_toolset_exposes_only_current_time() -> None:
    toolset = TimeCapability().get_toolset()
    tools = getattr(toolset, "tools", None)
    names = set(tools) if isinstance(tools, dict) else {getattr(t, "name", None) for t in tools}
    assert names == {CURRENT_TIME_TOOL_NAME}


def test_toolset_is_not_approval_wrapped() -> None:
    """The tool is read-only, so its toolset is a plain FunctionToolset — never
    wrapped in an approval toolset (nothing to prompt for)."""
    toolset = TimeCapability().get_toolset()
    assert getattr(toolset, "approval_required_func", None) is None


async def test_current_time_returns_now_context_without_shelling_out(monkeypatch) -> None:
    """The tool delegates to _now_context in-process. Asserted via a stub (not a
    fresh _now_context call, which could tick a second between calls)."""
    import local_runtime.harness.capabilities.time.capability as cap

    monkeypatch.setattr(cap, "_now_context", lambda tz=None: f"STUB_NOW[{tz}]")
    run = _tool_fn(TimeCapability().get_toolset(), CURRENT_TIME_TOOL_NAME)
    assert await run() == "STUB_NOW[None]"


async def test_current_time_passes_user_timezone_preference(monkeypatch) -> None:
    """The capability's user_timezone is threaded into _now_context."""
    import local_runtime.harness.capabilities.time.capability as cap

    monkeypatch.setattr(cap, "_now_context", lambda tz=None: f"STUB_NOW[{tz}]")
    run = _tool_fn(TimeCapability(user_timezone="Asia/Shanghai").get_toolset(), CURRENT_TIME_TOOL_NAME)
    assert await run() == "STUB_NOW[Asia/Shanghai]"


async def test_current_time_real_output_honors_timezone() -> None:
    """End-to-end (no stub): a set preference yields that zone's offset."""
    run = _tool_fn(TimeCapability(user_timezone="Asia/Shanghai").get_toolset(), CURRENT_TIME_TOOL_NAME)
    assert "+08:00" in await run()


def test_tool_description_carries_usage_not_a_baked_in_date() -> None:
    """Format, echo-back, and the no-shell-out rule live in the tool description,
    using a schematic placeholder rather than a concrete anchoring date."""
    import re

    d = _CURRENT_TIME_TOOL_DESCRIPTION
    assert "<YYYY-MM-DD>" in d  # schematic placeholder, not a real date
    assert not re.search(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d", d)
    assert "no arguments" in d.lower()
    assert "never" in d.lower() and "node" in d and "python" in d and "date" in d
    assert "state the resolved absolute time back" in d  # echo-back before writes


def test_now_context_has_offset_and_weekday() -> None:
    """_now_context yields an ISO timestamp with a UTC offset plus a weekday."""
    ctx = _now_context()
    assert "T" in ctx
    assert ("+" in ctx) or ("-" in ctx.split("T", 1)[1])
    assert ctx.rstrip().endswith(")")  # "(<Weekday>, <tz>)"


def test_now_context_honors_user_timezone_preference() -> None:
    """A user_timezone preference overrides the host clock; a bad or blank value
    falls back to host local so it can never break the tool."""
    assert "+08:00" in _now_context("Asia/Shanghai")
    assert "-0" in _now_context("America/New_York") or "-1" in _now_context("America/New_York")
    host = _now_context()
    assert _now_context("Not/AZone") == host  # invalid -> host fallback
    assert _now_context("   ") == host  # blank -> host fallback
    assert _now_context(None) == host
