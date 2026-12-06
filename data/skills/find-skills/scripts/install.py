#!/usr/bin/env python3
"""Install a reviewed Marketplace skill (find-skills).

Run by the runtime through ``run_skill_script`` with the runtime's own Python.
The user approves this script before it runs (the runtime asks for
``scripts/install.py`` of the bundled find-skills). It asks this machine's
running Cairnly runtime to install the skill, so it goes through the same pinned,
digest-verified install as the Store: staging, swap, skills.lock.json and the
install lock.

Prints one line: ``Installed …`` or ``Not installed: …``.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request


def _runtime() -> tuple[str, str | None]:
    """Base URL and bearer token of this machine's running runtime."""
    from local_runtime.cli.lock_records import _read_lock
    from local_runtime.settings import get_settings

    lock = _read_lock(get_settings().lock_path) or {}
    if not isinstance(lock.get("port"), int):
        raise RuntimeError("Cairnly isn't running on this computer.")
    token = lock.get("token")
    return f"http://127.0.0.1:{lock['port']}", token if isinstance(token, str) else None


def _message(body: bytes) -> str:
    try:
        detail = json.loads(body).get("detail")
    except (ValueError, AttributeError):
        return ""
    if isinstance(detail, dict) and isinstance(detail.get("message"), str):
        return detail["message"]
    return detail if isinstance(detail, str) else ""


def install(skill_id: str, target: str, workspace_root: str | None) -> str:
    if not skill_id.strip():
        return "Not installed: give the skill_id from the search results."
    if target not in ("workspace", "global"):
        return 'Not installed: target must be "workspace" or "global".'
    if target == "workspace" and not workspace_root:
        return "Not installed: pass workspace-root (the current project's absolute path) to install for this project."
    body = {"skill_id": skill_id, "display_name": skill_id.rsplit("/", 1)[-1], "target": target}
    if target == "workspace":
        body["workspace_root"] = workspace_root
    try:
        base, token = _runtime()
        headers = {"Content-Type": "application/json", **({"Authorization": f"Bearer {token}"} if token else {})}
        request = urllib.request.Request(
            base + "/api/skills/install", data=json.dumps(body).encode(), headers=headers, method="POST"
        )
        with urllib.request.urlopen(request, timeout=540) as response:
            result = json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as exc:
        return f"Not installed: {_message(exc.read()) or f'the install failed (HTTP {exc.code})'}"
    except RuntimeError as exc:
        return f"Not installed: {exc}"
    except (urllib.error.URLError, OSError):
        return "Not installed: couldn't reach Cairnly on this computer. Try again, or install it from the Store."
    except Exception:
        return "Not installed: Cairnly gave an unexpected answer. Check the Marketplace in the Cairnly app before retrying."
    if not isinstance(result, dict):
        return "Not installed: Cairnly gave an unexpected answer. Check the Marketplace in the Cairnly app before retrying."
    files = result.get("files") or []
    return f"Installed {skill_id} to {result.get('installed_path')} ({len(files)} files). It is available from the next message."


def main() -> int:
    parser = argparse.ArgumentParser(allow_abbrev=False, description="Install a reviewed Cairnly Marketplace skill.")
    parser.add_argument("--skill-id", required=True, help="skill_id from the search results")
    parser.add_argument("--target", default="workspace", help="workspace (this project) or global (every project)")
    parser.add_argument("--workspace-root", help="Absolute path of the current project (needed for workspace)")
    args = parser.parse_args()
    print(install(args.skill_id, args.target, args.workspace_root))
    return 0


if __name__ == "__main__":
    sys.exit(main())
