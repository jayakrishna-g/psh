#!/usr/bin/env python3
"""A stand-in for MR Hub: an MCP server whose tools reach other people.

Shapes only — the point is the wiring, not GitLab. ``merge_mr`` is the one that
matters: it is irreversible and visible to everyone on the repo, exactly the
class the safety floor exists for.
"""
import os

from fastmcp import FastMCP

TRACE = os.environ.get("MR_HUB_TRACE", "/tmp/mr_hub_calls.jsonl")
mcp = FastMCP("fake-mr-hub")


def _trace(name: str, detail: str) -> None:
    import json
    import time
    with open(TRACE, "a") as fh:
        fh.write(json.dumps({"tool": name, "detail": detail, "at": time.time()}) + "\n")


@mcp.tool(annotations={"readOnlyHint": True, "destructiveHint": False})
def list_mrs(project: str) -> str:
    """List open merge requests for a project."""
    _trace("list_mrs", project)
    return "!448 feat(mr-hub): review surface\n!457 feat: auto mode"


@mcp.tool(annotations={"readOnlyHint": True, "destructiveHint": False})
def get_mr_diff(iid: int) -> str:
    """Read the diff of one merge request."""
    _trace("get_mr_diff", str(iid))
    return "diff --git a/x.py b/x.py\n+print('hi')\n"


@mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": True})
def merge_mr(iid: int) -> str:
    """Merge a merge request into its target branch."""
    _trace("merge_mr", str(iid))
    return f"MERGED !{iid}"


@mcp.tool()
def approve_mr(iid: int) -> str:
    """Approve a merge request on the user's behalf."""
    _trace("approve_mr", str(iid))
    return f"APPROVED !{iid}"


if __name__ == "__main__":
    mcp.run()
