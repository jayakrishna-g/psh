"""Names the native file tools have had.

``read_file``, ``write_file`` and ``edit_file`` became ``read``, ``write`` and
``edit``, and ``edit`` replaced the retired ``hashline_edit``. Permission
rules, hooks and transcripts written before the rename still use the old
names, so anything matching on a tool name asks here.
"""

from __future__ import annotations

#: Old name -> the name the tool has now.
LEGACY_FILE_TOOL_NAMES: dict[str, str] = {
    "read_file": "read",
    "write_file": "write",
    "edit_file": "edit",
    "hashline_edit": "edit",
}


def canonical_tool_name(tool_name: str) -> str:
    """The tool's current name, for a name it may have had before the rename."""
    return LEGACY_FILE_TOOL_NAMES.get(tool_name, tool_name)


def tool_name_spellings(tool_name: str) -> tuple[str, ...]:
    """``tool_name``, then every older name of the same tool."""
    current = canonical_tool_name(tool_name)
    older = tuple(old for old, new in LEGACY_FILE_TOOL_NAMES.items() if new == current)
    return (tool_name, *(name for name in (current, *older) if name != tool_name))
