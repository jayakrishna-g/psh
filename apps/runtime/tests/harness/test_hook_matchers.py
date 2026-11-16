"""Which tool calls a hook's ``matcher`` selects, across the file-tool rename."""

from __future__ import annotations

import pytest
from local_runtime.harness.hooks.config import HookDefinition
from local_runtime.harness.hooks.events import HookEvent
from local_runtime.harness.tool_names import canonical_tool_name, tool_name_spellings


def _hook(matcher: str | None, event: HookEvent = HookEvent.PRE_TOOL_USE) -> HookDefinition:
    return HookDefinition(event=event, command="true", matcher=matcher)


@pytest.mark.parametrize("event", [HookEvent.PRE_TOOL_USE, HookEvent.POST_TOOL_USE])
@pytest.mark.parametrize(
    ("matcher", "tool"),
    [
        ("write_file|edit_file", "write"),
        ("write_file|edit_file", "edit"),
        ("write_file, edit_file", "edit"),
        ("read_file", "read"),
        ("^edit_file$", "edit"),
        (".*_file", "read"),
    ],
)
def test_a_hook_written_for_the_old_names_still_fires(
    event: HookEvent, matcher: str, tool: str
) -> None:
    assert _hook(matcher, event).matches(tool)


@pytest.mark.parametrize(
    ("matcher", "tool", "expected"),
    [
        ("write|edit", "write", True),
        ("^edit$", "edit", True),
        ("write_file|edit_file", "read", False),
        ("read_file", "execute", False),
        ("execute", "execute", True),
        ("mcp__memory__.*", "mcp__memory__store", True),
    ],
)
def test_current_names_and_other_tools_match_as_before(
    matcher: str, tool: str, expected: bool
) -> None:
    assert _hook(matcher).matches(tool) is expected


def test_session_end_reasons_are_not_tool_names() -> None:
    """Only tool events alias names; a SessionEnd matcher sees the reason as is."""
    assert not _hook("edit_file", HookEvent.SESSION_END).matches("edit")


def test_tool_name_spellings() -> None:
    assert tool_name_spellings("edit") == ("edit", "edit_file", "hashline_edit")
    assert tool_name_spellings("edit_file") == ("edit_file", "edit", "hashline_edit")
    assert canonical_tool_name("hashline_edit") == "edit"
    assert tool_name_spellings("execute") == ("execute",)
    assert canonical_tool_name("read_file") == "read"
    assert canonical_tool_name("glob") == "glob"
