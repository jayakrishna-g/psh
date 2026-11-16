"""Guard against fastmcp / fastmcp-slim version skew in uv.lock.

Both distributions install the same ``fastmcp`` package directory. When the
lock pins them at different versions, whichever wheel installs last owns the
files, leaving a mixed-version package where internal imports break with
"FastMCP server support is not installed" (the exact failure depends on wheel
install order, so it appears and disappears between otherwise-identical
builds — it took down the 26.826.0-beta.7 runtime at warm-up).
"""

from __future__ import annotations

import re
from pathlib import Path

LOCK = Path(__file__).resolve().parents[2] / "uv.lock"


def _locked_version(name: str) -> str | None:
    text = LOCK.read_text(encoding="utf-8")
    match = re.search(
        rf'^name = "{re.escape(name)}"\nversion = "([^"]+)"', text, re.MULTILINE
    )
    return match.group(1) if match else None


def test_fastmcp_and_slim_versions_match() -> None:
    full = _locked_version("fastmcp")
    slim = _locked_version("fastmcp-slim")
    assert full is not None, "fastmcp missing from uv.lock"
    if slim is None:
        return  # slim left the graph entirely — no conflict possible
    assert full == slim, (
        f"uv.lock pins fastmcp=={full} but fastmcp-slim=={slim}. Both install "
        "the same package directory; align the fastmcp pin in pyproject.toml "
        "with the fastmcp-slim version pydantic-ai-slim resolves to."
    )
