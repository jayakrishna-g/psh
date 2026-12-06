"""Stdio MCP server launcher for SDK-authored custom tools."""

from __future__ import annotations

import importlib
import json
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastmcp import FastMCP


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: python -m cairnly_runtime.sdk_mcp_server <manifest.json>")
    manifest = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise SystemExit("SDK MCP manifest must be a JSON object.")

    mcp = FastMCP(
        str(manifest.get("name") or "Cairnly SDK Tools"),
        version=str(manifest.get("version") or "1.0.0"),
    )
    tools = manifest.get("tools") or []
    if not isinstance(tools, list):
        raise SystemExit("SDK MCP manifest 'tools' must be a list.")

    for item in tools:
        if not isinstance(item, dict):
            continue
        import_path = item.get("import_path")
        name = item.get("name")
        if not isinstance(import_path, str) or not isinstance(name, str):
            continue
        fn = _load_callable(import_path)
        mcp.tool(
            name=name,
            description=(
                item.get("description")
                if isinstance(item.get("description"), str)
                else None
            ),
            annotations=(
                item.get("annotations")
                if isinstance(item.get("annotations"), dict)
                else None
            ),
            meta={
                "cairnly_sdk_input_schema": item.get("input_schema"),
            },
        )(fn)

    mcp.run(transport="stdio")


def _load_callable(import_path: str) -> Callable[..., Any]:
    module_name, _, qualname = import_path.partition(":")
    if not module_name or not qualname:
        raise SystemExit(f"Invalid SDK MCP import path: {import_path}")
    obj: Any = importlib.import_module(module_name)
    for part in qualname.split("."):
        obj = getattr(obj, part)
    if not callable(obj):
        raise SystemExit(f"SDK MCP import path is not callable: {import_path}")
    return obj


if __name__ == "__main__":
    main()
