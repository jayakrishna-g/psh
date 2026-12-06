#!/usr/bin/env python3
"""Check, pack and submit a skill to the Cairnly Marketplace (skill-submit).

Run by the runtime through ``run_skill_script`` with the runtime's own
Python. Without ``--submit`` nothing leaves this computer: it checks the
folder and packs it into a zip in the user's Downloads. With ``--submit`` and
``--note`` it also uploads that zip (or sends the link) to the web client as
the signed-in Cairnly user, using the runtime's own session, and returns the
submission's page. The session token is never printed.

Prints one JSON object:
``{"ok": true, "skill": ..., "zip_path": ..., "submit_url": ...}`` (checked and packed),
``{"ok": true, "submitted": true, "submission_id": ..., "status": ..., "url": ...}`` (submitted),
or ``{"ok": false, "problems": [...]}`` / ``{"ok": false, "error": {"code": ..., "message": ...}}``.

The checks mirror the Marketplace's own (``cairnly_sdk.skills`` limits and the
Marketplace file-type policy) so problems are fixed here, not after a rejection;
the Marketplace still checks everything again.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
import webbrowser
import zipfile
from pathlib import Path

# Same limits the Marketplace applies to one skill.
MAX_SKILL_BYTES = 20 * 1024 * 1024
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_FILES = 1000
_NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9]|-(?!-))*[a-z0-9]$|^[a-z0-9]$")
# Company policy 《AI工具安全合规操作与管理办法V1.0》 附表二 §2 (as the Marketplace enforces it).
_BANNED_SUFFIXES = (
    ".exe", ".dll", ".so", ".elf", ".bin", ".bat", ".cmd", ".com", ".msi",
    ".jsp", ".asp", ".php", ".ashx", ".vbs", ".hta", ".wsf", ".ps1", ".psm1", ".psd1",
    ".reg", ".docm", ".xlsm", ".pptm",
    ".tar", ".gz", ".tgz", ".bz2", ".xz", ".zst", ".7z", ".rar", ".iso", ".img",
    ".log", ".key", ".pem", ".crt",
)
_BANNED_NAMES = (".zshrc", ".sudoers")
_ENV_ALLOWED = (".env.example", ".env.sample", ".env.template")
_SCRIPT_SUFFIXES = (".py", ".js", ".ts", ".sh", ".bash", ".sql")
_SKIP_DIRS = {".git", "__pycache__", "node_modules", ".venv", ".DS_Store"}
_SUBMIT_PATH = "/marketplace/submit"
_MAX_NOTE = 1000


def _web_client_url() -> str:
    try:
        from local_runtime.settings import get_settings

        url = str(get_settings().web_client_bff_url or "").strip()
        if url:
            return url.rstrip("/")
    except Exception:
        pass
    return (os.environ.get("CAIRNLY_WEB_CLIENT_URL") or "http://127.0.0.1:3000").rstrip("/")


def _front_matter(skill_md: Path) -> dict[str, str]:
    text = skill_md.read_text(encoding="utf-8", errors="replace")
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end == -1:
        return {}
    fields: dict[str, str] = {}
    for line in text[3:end].splitlines():
        key, sep, value = line.partition(":")
        if sep and key.strip() in ("name", "description"):
            fields[key.strip()] = value.strip().strip("'\"")
    return fields


def _files(root: Path) -> list[Path]:
    out = []
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root)
        if any(part in _SKIP_DIRS for part in rel.parts):
            continue
        if path.is_file() or path.is_symlink():
            out.append(path)
    return out


def check(root: Path) -> tuple[str | None, list[Path], list[str]]:
    problems: list[str] = []
    skill_md = root / "SKILL.md"
    if not skill_md.is_file():
        return None, [], [f"No SKILL.md in {root}. A skill is a folder with a SKILL.md at its top."]
    meta = _front_matter(skill_md)
    name = meta.get("name", "")
    if not name:
        problems.append("SKILL.md needs front matter with a name (--- name: my-skill ---).")
    elif not _NAME_RE.match(name) or len(name) > 64:
        problems.append(f"Skill name {name!r} must be lowercase letters, digits and single hyphens (max 64).")
    if not meta.get("description"):
        problems.append("SKILL.md front matter needs a description of what the skill does and when to use it.")

    files = _files(root)
    total = 0
    for path in files:
        rel = path.relative_to(root).as_posix()
        lower = path.name.lower()
        if path.is_symlink():
            problems.append(f"{rel} is a link; include the real file instead.")
            continue
        size = path.stat().st_size
        total += size
        if size > MAX_FILE_BYTES:
            problems.append(f"{rel} is {size // 1024 // 1024} MB; files must be 5 MB or less.")
        if lower in _BANNED_NAMES or lower.endswith(_BANNED_SUFFIXES) or (
            lower.startswith(".env") and lower not in _ENV_ALLOWED
        ):
            problems.append(f"{rel} is a file type the Marketplace policy doesn't allow in skills; remove it.")
        elif lower == "skill.md" and rel != "SKILL.md":
            problems.append(f"{rel}: SKILL.md belongs only at the skill's root; is this a misnamed file?")
        elif lower.endswith(_SCRIPT_SUFFIXES) and not rel.startswith("scripts/"):
            problems.append(f"{rel} is a script outside scripts/; move it into scripts/ (or the reviewer must justify it).")
    if len(files) > MAX_FILES:
        problems.append(f"The skill has {len(files)} files; the limit is {MAX_FILES}.")
    if total > MAX_SKILL_BYTES:
        problems.append(f"The skill is {total // 1024 // 1024} MB; the limit is 20 MB.")
    return name or None, files, problems


def pack(root: Path, name: str, files: list[Path], out_dir: Path) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / f"{name}.zip"
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in files:
            zf.write(path, f"{name}/{path.relative_to(root).as_posix()}")
    return target


def submit_url(link: str | None) -> str:
    url = _web_client_url() + _SUBMIT_PATH
    return f"{url}?{urllib.parse.urlencode({'link': link})}" if link else url


def _runtime_session_token() -> str | None:
    """The signed-in user's Cairnly session, from this machine's running runtime."""
    try:
        from local_runtime.cli import _read_lock
        from local_runtime.settings import get_settings

        lock = _read_lock(get_settings().lock_path) or {}
        port, local_token = lock.get("port"), lock.get("token")
        if not isinstance(port, int):
            return None
        request = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/auth/session-token",
            headers={"Authorization": f"Bearer {local_token}"} if isinstance(local_token, str) else {},
        )
        with urllib.request.urlopen(request, timeout=15) as response:
            token = json.loads(response.read() or b"{}").get("session_token")
        return token if isinstance(token, str) and token else None
    except Exception:
        return None


def _multipart(fields: dict[str, str], file: tuple[str, bytes] | None) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    parts: list[bytes] = []
    for key, value in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
    if file is not None:
        filename, data = file
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            "Content-Type: application/zip\r\n\r\n".encode() + data + b"\r\n"
        )
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def submit(zip_path: Path | None, link: str | None, note: str) -> dict:
    """Send the submission as the signed-in user; the result for the agent."""
    token = _runtime_session_token()
    if not token:
        return {"ok": False, "error": {"code": "not_signed_in",
                "message": "Cairnly isn't signed in here, so it can't submit for you. Open submit_url and submit there."}}
    fields = {"note": note}
    if link:
        fields["link"] = link
    body, content_type = _multipart(fields, None if link else (zip_path.name, zip_path.read_bytes()))
    base = _web_client_url()
    request = urllib.request.Request(
        base + "/api/marketplace/submissions",
        data=body,
        method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": content_type, "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=150) as response:
            result = json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read() or b"{}")
        except Exception:
            detail = {}
        error = detail.get("detail") if isinstance(detail.get("detail"), dict) else detail.get("error") or detail
        code = (error or {}).get("code") or ("not_signed_in" if exc.code == 401 else f"http_{exc.code}")
        message = (error or {}).get("message") or f"The Marketplace answered {exc.code}."
        return {"ok": False, "error": {"code": code, "message": message}}
    except Exception as exc:
        return {"ok": False, "error": {"code": "unreachable", "message": f"Couldn't reach {base}: {exc}"}}
    submission_id = result.get("submission_id")
    return {
        "ok": True,
        "submitted": True,
        "skill": result.get("display_name"),
        "submission_id": submission_id,
        "status": result.get("status"),
        "scan": (result.get("scan") or {}).get("status"),
        "url": f"{base}/marketplace/submissions/{submission_id}" if submission_id else f"{base}/marketplace/submissions",
    }


def main() -> int:
    parser = argparse.ArgumentParser(allow_abbrev=False, description="Get a skill ready to submit.")
    parser.add_argument("--skill-dir", "--skill_dir", dest="skill_dir", required=True, help="Absolute path of the skill folder (holds SKILL.md)")
    parser.add_argument("--link", help="Public GitHub / GitLab URL of the skill folder, if any")
    parser.add_argument("--out-dir", "--out_dir", dest="out_dir", help="Where to write the zip (default: ~/Downloads)")
    parser.add_argument(
        "--open",
        choices=("none", "system"),
        default="none",
        help="none (default): only return submit_url, which the agent opens in Cairnly's own browser; "
        "system: open it in the default browser (fallback when Cairnly's browser isn't available)",
    )
    parser.add_argument("--submit", action="store_true",
                        help="Also submit it as the signed-in user (needs --note); only after the user said so")
    parser.add_argument("--note", default="", help="Why the skill is needed (shown to reviewers), up to 1000 characters")
    args = parser.parse_args()

    root = Path(args.skill_dir).expanduser()
    if not root.is_dir():
        print(json.dumps({"ok": False, "problems": [f"{root} isn't a folder."]}))
        return 0
    link = (args.link or "").strip() or None
    if link and not link.startswith("https://"):
        print(json.dumps({"ok": False, "problems": ["--link must be an https:// GitHub or GitLab URL."]}))
        return 0
    name, files, problems = check(root)
    if problems or name is None:
        print(json.dumps({"ok": False, "problems": problems}))
        return 0
    out_dir = Path(args.out_dir).expanduser() if args.out_dir else Path.home() / "Downloads"
    zip_path = pack(root, name, files, out_dir)
    url = submit_url(link)
    if args.submit:
        note = " ".join(args.note.split())
        if not note:
            print(json.dumps({"ok": False, "error": {"code": "note_required",
                              "message": "Ask the user why the skill is needed, then pass it as --note."}}))
            return 0
        result = submit(None if link else zip_path, link, note[:_MAX_NOTE])
        result.setdefault("zip_path", str(zip_path))
        result.setdefault("submit_url", url)
        print(json.dumps(result))
        return 0
    opened = args.open == "system" and bool(webbrowser.open(url))
    print(json.dumps({"ok": True, "skill": name, "files": len(files), "zip_path": str(zip_path),
                      "submit_url": url, "opened": opened}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
