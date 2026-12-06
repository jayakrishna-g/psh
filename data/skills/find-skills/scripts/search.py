#!/usr/bin/env python3
"""Search Official skills in the Cairnly Marketplace (find-skills).

Run by the runtime through ``run_skill_script``, with the runtime's own
Python, so it asks this machine's running Cairnly runtime: the runtime calls the
Marketplace with the user's sign-in, exactly as the Store does. Read-only.

Prints one JSON object: ``{"skills": [...], "total": N, "more_available": bool}``
or ``{"error": "...", "skills": []}``.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

MAX_RESULTS = 8


def _runtime() -> tuple[str, str | None]:
    """Base URL and bearer token of this machine's running runtime."""
    from local_runtime.cli.lock_records import _read_lock
    from local_runtime.settings import get_settings

    lock = _read_lock(get_settings().lock_path) or {}
    if not isinstance(lock.get("port"), int):
        raise RuntimeError("Cairnly isn't running on this computer.")
    token = lock.get("token")
    return f"http://127.0.0.1:{lock['port']}", token if isinstance(token, str) else None


def _get(path: str) -> object:
    base, token = _runtime()
    request = urllib.request.Request(base + path, headers={"Authorization": f"Bearer {token}"} if token else {})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read() or b"null")


def _installed(workspace_root: str | None) -> dict[str, dict]:
    query = "?" + urllib.parse.urlencode({"workspace_root": workspace_root}) if workspace_root else ""
    revisions = _get("/api/skills/installed-revisions" + query)
    if not isinstance(revisions, dict):
        return {}
    return {**(revisions.get("global") or {}), **(revisions.get("workspace") or {})}


def _folder_present(item: dict, workspace_root: str | None) -> bool:
    """Skills installed from the Store without a lock entry: a folder with the
    skill's name holds a SKILL.md, globally or in this project."""
    from local_runtime.settings import data_dir

    try:
        roots = [data_dir() / "skills"]
    except Exception:
        roots = []
    roots = roots + ([Path(workspace_root) / ".cairnly" / "skills"] if workspace_root else [])
    item_id = str(item.get("item_id") or "")
    names = {str(item.get("install_name") or ""), item_id.rsplit("/", 1)[-1].rsplit("@", 1)[-1]}
    return any((root / name / "SKILL.md").is_file() for name in names if name and "/" not in name for root in roots)


def search(query: str, workspace_root: str | None) -> dict:
    if not query.strip():
        return {"error": "Give a few keywords to search for.", "skills": []}
    try:
        path = "/api/store/skills/catalog?" + urllib.parse.urlencode(
            {"store_type": "in_house", "q": query[:200], "limit": 50}
        )
        payload = _get(path)
        installed = _installed(workspace_root)
    except urllib.error.HTTPError as exc:
        if exc.code == 401:
            return {"error": "Sign in to Cairnly again, then retry.", "skills": []}
        return {"error": "Marketplace is unavailable right now. Try again in a moment.", "skills": []}
    except RuntimeError as exc:
        return {"error": str(exc), "skills": []}
    except Exception:
        return {"error": "Marketplace is unavailable right now. Try again in a moment.", "skills": []}
    items = payload.get("items", []) if isinstance(payload, dict) else []
    items = [item for item in items if isinstance(item, dict)]
    skills = []
    for item in items[:MAX_RESULTS]:
        reviewed = item.get("reviewed") is True
        skills.append(
            {
                "skill_id": item.get("skill_id"),
                "name": item.get("display_name"),
                "description": item.get("description"),
                "author": item.get("author"),
                "installed": installed.get(str(item.get("install_name")), {}).get("skill_id") == item.get("skill_id")
                if reviewed
                else _folder_present(item, workspace_root),
                # Reviewed skills install with scripts/install.py, pinned to the
                # approved version; the rest are installed from the Store.
                "install": "scripts/install.py" if reviewed else "Store only",
            }
        )
    return {"skills": skills, "total": len(skills), "more_available": len(items) > MAX_RESULTS}


def main() -> int:
    parser = argparse.ArgumentParser(allow_abbrev=False, description="Search Official skills in the Cairnly Marketplace.")
    parser.add_argument("--query", required=True, help="A few keywords, e.g. 'pdf forms'")
    parser.add_argument("--workspace-root", help="Absolute path of the current project, to report project installs")
    args = parser.parse_args()
    print(json.dumps(search(args.query, args.workspace_root)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
