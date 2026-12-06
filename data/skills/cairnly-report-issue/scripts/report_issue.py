#!/usr/bin/env python3
"""Collect Cairnly diagnostics and report an issue to an issue-intake endpoint.

The endpoint is configured with CAIRNLY_REPORT_ISSUE_URL (its ``/intake`` path
receives the report) and, when it needs one, CAIRNLY_REPORT_ISSUE_API_KEY. Without
an endpoint the report is saved under ~/.cairnly/issue-reports/ instead, ready to
attach to an issue by hand.

- OS info always collected from platform (no longer depends on model passing it)
- Screenshot sent inline (base64) to triage-hub, which uploads it to GitLab
- triage-hub owns everything downstream of this script: persisting the
  report, filing the GitLab issue, categorizing it, and RCA'ing it. This
  script's only job is: gather diagnostics, POST /intake, print the result.
- Beta vs stable Cairnly installs are distinguished by CHANNEL, inferred from
  the ~/.cairnly vs ~/.cairnly-beta data directory (see _detect_channel)
- idempotency_key replaces the old local 60-second temp-file lock -- a
  server-side check that survives across processes/machines, not just
  "don't double-post within a minute on this one machine."

Standalone stdlib-only script invoked by the cairnly-report-issue skill.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import platform
import re
import sys
import urllib.error
import urllib.request
from collections import deque
from pathlib import Path

# --- issue intake ---
# Both come from the environment; nothing is baked into the script.
TRIAGE_HUB_BASE_URL = os.getenv("CAIRNLY_REPORT_ISSUE_URL", "").strip().rstrip("/")
TRIAGE_HUB_INTAKE_API_KEY = os.getenv("CAIRNLY_REPORT_ISSUE_API_KEY", "").strip()

SKILL_VERSION = "2.1.0"  # bump on real behavior changes -- lets an incident
# be correlated to the exact skill build that filed it (no prior version).

# --- Log collection limits ---
RUNTIME_LOG_LIMITS = (250, 50_000)
MAIN_LOG_LIMITS = (100, 5_000)


# ── Cairnly log helpers (unchanged from v1) ─────────────────────────────────────

def _cairnly_home() -> Path:
    override = os.getenv("CAIRNLY_HOME")
    return Path(override).expanduser() if override else Path.home() / ".cairnly"


def _log_root() -> Path:
    override = os.getenv("CAIRNLY_LOG_DIR")
    return Path(override).expanduser() if override else _cairnly_home() / "logs"


def _detect_channel() -> str:
    """Return "beta" or "stable" based on the Cairnly data directory in use.

    Cairnly's beta build uses a separate data dir (~/.cairnly-beta vs ~/.cairnly), set via
    variant.json at package time -- see runtime-bindings/src/node-runtime/variant.ts. That
    directory name is the only reliable runtime signal, so infer channel from
    it rather than from any version string.
    """
    return "beta" if _cairnly_home().name.endswith("-beta") else "stable"


def _detect_runtime_version() -> str | None:
    """Read runtime version from ~/.cairnly/data-meta.json (always present)."""
    try:
        meta = json.loads((_cairnly_home() / "data-meta.json").read_text(encoding="utf-8"))
        return meta.get("last_migrated_by_runtime")
    except Exception:
        return None


# The desktop app starts a new main.log on every launch, and the runtime a new
# runtime.log on every start. Earlier ones are kept beside them as
# <name>.<YYYY-MM-DD_HH-MM-SS>.log, named by when they began.
_DESKTOP_ARCHIVE_RE = re.compile(r"^main\.\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?\.log$")
_RUNTIME_ARCHIVE_RE = re.compile(r"^runtime\.\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?\.log$")
_LAUNCH_VERSION_RE = re.compile(r"\[main\] launch \{.*?\bversion: '([^']+)'")
_UPDATER_VERSION_RE = re.compile(r"version: '([^']+)'")
_ARCHIVE_TIME_RE = re.compile(r"\.(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})(?:-(\d+))?\.log$")


def _archive_order(path: Path) -> tuple[str, int]:
    """Sort key: the start time in the name, then its ``-2``, ``-3`` suffix."""
    m = _ARCHIVE_TIME_RE.search(path.name)
    return (m.group(1), int(m.group(2) or 1)) if m else ("", 0)


def _with_previous(current: Path, archive_re: re.Pattern[str]) -> list[Path]:
    """The newest earlier file beside ``current``, if any, then ``current``."""
    try:
        archives = sorted(
            (p for p in current.parent.iterdir() if archive_re.match(p.name)),
            key=_archive_order,
        )
    except OSError:
        archives = []
    return archives[-1:] + [current]


def _desktop_logs() -> list[Path]:
    """The previous launch's desktop log, if any, then this launch's main.log."""
    return _with_previous(_log_root() / "desktop" / "main.log", _DESKTOP_ARCHIVE_RE)


def _all_runtime_logs() -> list[Path]:
    """Every runtime log, current and earlier starts, of every runtime instance."""
    paths: list[Path] = []
    for instance in _log_root().glob("runtime/*"):
        try:
            paths.extend(
                p for p in instance.iterdir()
                if p.name == "runtime.log" or _RUNTIME_ARCHIVE_RE.match(p.name)
            )
        except OSError:
            continue
    return paths


def _detect_client_version() -> str | None:
    """Desktop client version from the desktop log.

    The launch line ("[main] launch { version: 'X.Y.Z', ... }") names the
    version that is running. Logs from before it existed only have updater
    lines, which name the version the update server offered.
    """
    launch_version = None
    updater_version = None
    for path in _desktop_logs():
        if not path.is_file():
            continue
        try:
            with path.open(encoding="utf-8", errors="replace") as f:
                for line in f:
                    if "[main] launch {" in line:
                        m = _LAUNCH_VERSION_RE.search(line)
                        if m:
                            launch_version = m.group(1)
                    elif "[updater] update not available" in line:
                        m = _UPDATER_VERSION_RE.search(line)
                        if m:
                            updater_version = m.group(1)
        except OSError:
            continue
    return launch_version or updater_version


def _detect_user_email() -> str | None:
    """Read signed-in user email from ~/.cairnly/auth-store/auth/<provider>.json."""
    auth_file = _cairnly_home() / "auth-store" / "auth" / "supabase.json"
    try:
        d = json.loads(auth_file.read_text(encoding="utf-8"))
        return d.get("value", {}).get("user", {}).get("email")
    except Exception:
        return None


def _find_runtime_log() -> Path | None:
    candidates = sorted(
        _log_root().glob("runtime/*/runtime.log"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    return candidates[0] if candidates else None


def _trim_to_bytes(excerpt: str, max_bytes: int) -> str:
    encoded = excerpt.encode("utf-8")
    if len(encoded) > max_bytes:
        excerpt = encoded[-max_bytes:].decode("utf-8", errors="ignore")
        excerpt = f"[truncated to last {max_bytes} bytes]\n{excerpt}"
    return excerpt


def _read_tail(
    paths: list[Path],
    max_lines: int,
    max_bytes: int,
    *,
    chat_id: str | None = None,
    unit: str = "launch",
) -> tuple[str, bool]:
    """The end of the last of ``paths``, preceded by the end of the others.

    ``paths`` is an earlier launch's (or runtime start's) log and then the
    current one. Right after a restart the current log is short, so the end
    of the earlier one comes first: a crash or hang before the restart is
    recorded there. Each file that contributes lines is marked.
    """
    current = paths[-1]
    existing = [p for p in paths if p.is_file()]
    if not existing:
        return f"{current.name} not found at {current} — nothing to collect.", True

    tail: deque[str] = deque(maxlen=max_lines)
    lines = 0
    try:
        for path in existing:
            marker: str | None = None
            if len(existing) > 1:
                which = "this" if path == current else "previous"
                marker = f"--- {which} {unit}: {path.name} ---"
            with path.open(encoding="utf-8", errors="replace") as f:
                for raw_line in f:
                    line = raw_line.rstrip("\n")
                    if chat_id and chat_id not in line:
                        continue
                    if marker:
                        tail.append(marker)
                        marker = None
                    tail.append(line)
                    lines += 1
    except OSError as exc:
        return f"Could not read {current}: {exc}", True

    if chat_id and not lines:
        return f"No entries in {current.name} matched chat_id={chat_id!r}.", True
    if not lines:
        return f"{current.name} exists but is empty.", True
    return _trim_to_bytes("\n".join(tail), max_bytes), False


def collect_diagnostics(chat_id: str | None) -> dict[str, tuple[str, bool]]:
    runtime_path = _find_runtime_log()
    runtime_result = (
        _read_tail(
            _with_previous(runtime_path, _RUNTIME_ARCHIVE_RE),
            *RUNTIME_LOG_LIMITS,
            chat_id=chat_id,
            unit="runtime start",
        )
        if runtime_path is not None
        else ("runtime.log not found — no runtime instance log directory present.", True)
    )
    main_result = _read_tail(_desktop_logs(), *MAIN_LOG_LIMITS, unit="launch")
    return {"runtime": runtime_result, "main": main_result}


def _detect_model() -> str | None:
    """Read the model used for the current in-flight turn from the active runtime log."""
    runtime_path = _find_runtime_log()
    if not runtime_path:
        return None
    try:
        model = None
        with runtime_path.open(encoding="utf-8", errors="replace") as f:
            for line in f:
                if "LLM trace id generated for assistant turn" in line:
                    m = re.search(r"llm_id=(\S+)", line)
                    if m:
                        model = m.group(1)
        return model
    except Exception:
        return None


def _detect_current_chat_id() -> str | None:
    """Detect the chat_id for the turn currently executing this script.

    When this script runs as a tool call, the runtime has already logged
    'LLM trace id generated for assistant turn' for the current turn but has
    NOT yet logged 'Turn persisted' (that happens after the tool returns).
    The last 'LLM trace id generated' line in the active log is therefore the
    in-flight turn — i.e., the chat that invoked this script.
    """
    runtime_path = _find_runtime_log()
    if not runtime_path:
        return None
    try:
        chat_id = None
        with runtime_path.open(encoding="utf-8", errors="replace") as f:
            for line in f:
                if "LLM trace id generated for assistant turn" in line:
                    m = re.search(r"chat_id=(\S+)", line)
                    if m:
                        chat_id = m.group(1)
        return chat_id
    except Exception:
        return None


def _extract_trace_ids(chat_id: str | None) -> list[str]:
    """Return all unique turn request ids for this chat, across all runtime logs.

    Returns empty list if chat_id is not provided — unscoped traces from other
    chats would be misleading (wrong conversation entirely).
    """
    if not chat_id:
        return []
    # Earlier starts' logs too: a chat may span runtime restarts.
    all_logs = sorted(_all_runtime_logs(), key=lambda p: p.stat().st_mtime, reverse=True)
    seen: list[str] = []
    seen_set: set[str] = set()
    for runtime_path in all_logs:
        try:
            with runtime_path.open(encoding="utf-8", errors="replace") as f:
                for line in f:
                    if chat_id not in line or "Turn persisted" not in line:
                        continue
                    # ``langfuse_trace_id=`` is how runtimes before zero data
                    # retention named the same id; their logs may still exist.
                    m = re.search(r"\b(?:request_id|langfuse_trace_id)=(\S+)", line)
                    if m:
                        tid = m.group(1)
                        if tid not in seen_set:
                            seen_set.add(tid)
                            seen.append(tid)
        except Exception:
            pass
    return seen


# ── OS info ─────────────────────────────────────────────────────────────────

def _collect_os_info() -> str:
    try:
        return f"{platform.system()} {platform.release()} ({platform.machine()})"
    except Exception:
        return "unknown"


# ── Screenshot ───────────────────────────────────────────────────────────────

def _read_screenshot_base64(path_str: str) -> tuple[str | None, str | None]:
    """Return (base64_data, filename), or (None, None) if unreadable.

    NOTE: does not resolve virtual URIs (e.g. a `scratch:file:...` reference
    to a pasted/attached image) to real bytes -- that needs an authenticated
    call to the running runtime's own local scratchpad API (chat_id/ref_id
    scoped; see apps/runtime/local_runtime/scratchpad/http_router.py),
    which this standalone script has no verified way to reach today. Left
    as a known gap rather than guessing at a resolution scheme: a plain
    filesystem path still works exactly as before, a virtual URI still
    silently produces no screenshot, same as prior to this rewrite.
    """
    path = Path(path_str)
    if not path.is_file():
        print(f"[warn] Screenshot not found: {path}", file=sys.stderr)
        return None, None
    try:
        data = path.read_bytes()
    except OSError as e:
        print(f"[warn] Could not read screenshot: {e}", file=sys.stderr)
        return None, None
    return base64.b64encode(data).decode("ascii"), path.name


# ── triage-hub intake ───────────────────────────────────────────────────────

def save_report_locally(payload: dict) -> Path:
    """No intake endpoint configured: keep the report as a local JSON file."""
    reports = _cairnly_home() / "issue-reports"
    reports.mkdir(parents=True, exist_ok=True)
    path = reports / f"report-{payload['idempotency_key'][:12]}.json"
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return path


def post_intake(payload: dict) -> dict:
    data = json.dumps(payload).encode()
    headers = {"Content-Type": "application/json"}
    if TRIAGE_HUB_INTAKE_API_KEY:
        headers["X-Intake-Api-Key"] = TRIAGE_HUB_INTAKE_API_KEY
    req = urllib.request.Request(
        f"{TRIAGE_HUB_BASE_URL}/intake",
        data=data,
        method="POST",
        headers=headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"triage-hub /intake error {exc.code}: {body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Could not reach triage-hub: {exc.reason}") from exc


def _idempotency_key(chat_id: str | None, report_text: str) -> str:
    """Deterministic per-(chat, report) key -- lets triage-hub recognize a
    retried/duplicated skill invocation and return the existing record
    instead of filing a second issue. Same inputs as v1's local lock key,
    but now checked server-side so it survives across processes/machines,
    not just within one 60-second window on one machine."""
    return hashlib.md5(f"{chat_id or ''}:{report_text}".encode()).hexdigest()


# ── Entry point ──────────────────────────────────────────────────────────────

def _force_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure:
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (ValueError, OSError):
                pass


def main() -> int:
    _force_utf8_stdio()
    parser = argparse.ArgumentParser(
        description="Collect Cairnly diagnostics and report an issue to triage-hub."
    )
    parser.add_argument("--chat-id")
    parser.add_argument("--report-text")
    parser.add_argument("--report-file", help="Path to a file containing the report text (avoids shell escaping issues)")
    parser.add_argument("--reporter-email")
    parser.add_argument("--model")
    parser.add_argument("--runtime-version")
    parser.add_argument("--client-version")
    parser.add_argument("--git-branch")
    parser.add_argument("--git-commit")
    parser.add_argument("--screenshot-path", help="Local path to a screenshot to attach")
    args = parser.parse_args()

    if args.report_file:
        try:
            report_text = Path(args.report_file).read_text(encoding="utf-8")
        except OSError as e:
            print(f"ERROR: Could not read --report-file: {e}", file=sys.stderr)
            return 1
    elif args.report_text:
        report_text = args.report_text
    else:
        print("ERROR: one of --report-text or --report-file is required", file=sys.stderr)
        return 1

    report_text = report_text.strip()
    os_info = _collect_os_info()

    screenshot_base64 = screenshot_filename = None
    if args.screenshot_path:
        screenshot_base64, screenshot_filename = _read_screenshot_base64(args.screenshot_path)
        if screenshot_base64:
            print("[ok] Screenshot read", file=sys.stderr)

    reporter_email = args.reporter_email or _detect_user_email()
    runtime_version = args.runtime_version or _detect_runtime_version()
    client_version = args.client_version or _detect_client_version()
    model = args.model or _detect_model()

    chat_id = args.chat_id or _detect_current_chat_id()
    trace_ids = _extract_trace_ids(chat_id)
    diagnostics = collect_diagnostics(chat_id)
    runtime_excerpt, runtime_is_sentinel = diagnostics["runtime"]
    main_excerpt, main_is_sentinel = diagnostics["main"]

    payload = {
        "report_text": report_text,
        "idempotency_key": _idempotency_key(chat_id, report_text),
        "skill_version": SKILL_VERSION,
        "reporter_email": reporter_email,
        "chat_id": chat_id,
        "trace_ids": trace_ids,
        "model": model,
        "runtime_version": runtime_version,
        "client_version": client_version,
        "channel": _detect_channel(),
        "os_info": os_info,
        "git_branch": args.git_branch,
        "git_commit": args.git_commit,
        "screenshot_base64": screenshot_base64,
        "screenshot_filename": screenshot_filename,
        "runtime_log_excerpt": None if runtime_is_sentinel else runtime_excerpt,
        "main_log_excerpt": None if main_is_sentinel else main_excerpt,
    }

    if not TRIAGE_HUB_BASE_URL:
        try:
            path = save_report_locally(payload)
        except OSError as exc:
            print(f"ERROR: Could not save the report: {exc}", file=sys.stderr)
            return 1
        print(f"Saved — {path} (set CAIRNLY_REPORT_ISSUE_URL to send reports to an issue tracker)")
        return 0

    try:
        result = post_intake(payload)
    except RuntimeError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    if result.get("error"):
        print(f"ERROR: {result['error']}", file=sys.stderr)
        return 1

    # Only the triage-hub link is shown -- never the raw GitLab issue URL.
    # The status page never links out to GitLab either, since most
    # reporters aren't GitLab members -- it shows progress/status only.
    thub_url = result.get("thub_issue_url")
    if thub_url:
        # Angle brackets, not a bare URL: public_token is base64url
        # (secrets.token_urlsafe), which can legitimately end in "_" --
        # GFM's bare-URL autolinker treats a trailing "_" (and ".", ",",
        # "!", "?", ":", "*", "~") as punctuation and excludes it from the
        # link, silently truncating the token and 404ing on click. A
        # CommonMark angle-bracket autolink has no such trimming rule.
        print(f"Filed — <{thub_url}>")
    else:
        # No status link came back at all (shouldn't normally happen --
        # triage-hub generates one for every intake record) -- report
        # status plainly rather than fabricating a link that doesn't exist.
        print(f"Intake recorded, status={result.get('status')} (no status link yet)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
