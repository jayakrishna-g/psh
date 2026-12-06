"""Install Marketplace-reviewed skills byte-for-byte.

Marketplace answers ``resolve-install`` for a reviewed skill with its current
approved revision, either as our own copy (``marketplace_archive``: an
archive of just the skill folder, fetched through the gateway with the
user's sign-in) or pinned to a commit (``upstream_pinned``): GitHub's codeload
archive at that commit (anonymous), or the configured GitLab's archive at that
commit (with the configured ``GITLAB_PAT``). The archive is read and validated in one pass,
only the skill folder is kept, and nothing is installed unless its files hash
to the approved ``content_digest``. Files are staged outside the skills
folder (the skills library discovers ``SKILL.md`` in hidden folders too) and
swapped into place. ``skills.lock.json`` next to the skills folder records
which skill and revision own each installed name.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import stat
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import quote, urlsplit

import httpx2
import structlog
from fastapi import HTTPException
from local_runtime.gateway.proxy import GatewayProxy, GatewayProxyError
from local_runtime.network.http import make_http_client
from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.settings import data_dir
from cairnly_sdk.skills import (
    SkillArchiveError,
    content_digest,
    extract_to_directory,
    read_skill_archive,
)

if TYPE_CHECKING:

    from collections.abc import Sequence

    from cairnly_sdk.skills.archive import SkillArchiveContents, SkillFile

logger = structlog.get_logger(__name__)

# Marketplace answers with our copy (marketplace_archive) only when it has one.
SUPPORTED_INSTALL_TYPES = ("upstream_pinned", "marketplace_archive")
LOCK_FILE_NAME = "skills.lock.json"
STAGING_DIR_NAME = ".staging"
MAX_ARCHIVE_BYTES = 100 * 1024 * 1024
_GITHUB_ARCHIVE_HOST = "codeload.github.com"
_OLD_MARKER = ".old-"
# 8 hex chars keep staged paths short (Windows MAX_PATH); older installs used 32.
_STAGED_RE = re.compile(r"^([a-z0-9-]{1,64})\.(new|old)-[0-9a-f]{8,32}$")
# Same agentskills.io rule the legacy install path enforces.
_SKILL_NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9]|-(?!-))*[a-z0-9]$|^[a-z0-9]$")
_COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

# One lock per skills root: recovery, the ownership check, the swap and the
# skills.lock.json update must not interleave with another install into the
# same root. Downloads and verification run outside it.
_root_locks: dict[str, asyncio.Lock] = {}


def root_lock(skills_root: Path) -> asyncio.Lock:
    """The per-root install lock; legacy installs take it too."""
    # normcase: one lock for C:\\Users and c:\\users on Windows (a no-op elsewhere).
    return _root_locks.setdefault(os.path.normcase(str(skills_root)), asyncio.Lock())


_WINDOWS = os.name == "nt"
# Windows refuses to rename while any process holds a file open (Defender
# scanning freshly extracted files, a skill script running from the folder, a
# reader of skills.lock.json). atomic_replace retries PermissionError with
# backoff; 15 attempts is about 2 s, enough for a scan to finish.
_REPLACE_ATTEMPTS = 15


def _replace(src: Path, dst: Path) -> None:
    atomic_replace(src, dst, attempts=_REPLACE_ATTEMPTS)


def _clear_readonly_and_retry(func: Any, path: str, exc: BaseException) -> None:
    """rmtree's onexc: Windows won't delete a read-only file or folder, so clear
    the flag and retry that delete once. Anything else is left behind (best
    effort, like ignore_errors), and links are never followed."""
    if not _WINDOWS or func not in (os.unlink, os.rmdir) or not isinstance(exc, PermissionError):
        return
    if os.path.islink(path):
        return
    with contextlib.suppress(OSError):
        os.chmod(path, stat.S_IWRITE)
        func(path)


def remove_tree_quietly(path: Path) -> None:
    """Best-effort delete of a staged or set-aside folder; never raises."""
    with contextlib.suppress(Exception):
        shutil.rmtree(path, onexc=_clear_readonly_and_retry)


def _error(status_code: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status_code, detail={"code": code, "message": message})


def _invalid_descriptor() -> HTTPException:
    return _error(502, "invalid_descriptor", "Marketplace returned an invalid install descriptor")


def skills_root_paths(skills_root: Path) -> tuple[Path, Path]:
    """(staging dir, lock file) for a skills root. Both sit beside it, on the
    same filesystem, so renames into the root are atomic."""
    return skills_root.parent / STAGING_DIR_NAME, skills_root.parent / LOCK_FILE_NAME


class LockFileUnreadable(Exception):
    """skills.lock.json exists but can't be parsed; installs must not rewrite it."""


def _load_lock(skills_root: Path) -> dict[str, dict[str, Any]]:
    _, lock_path = skills_root_paths(skills_root)
    try:
        data = json.loads(lock_path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (json.JSONDecodeError, UnicodeDecodeError, OSError) as exc:
        raise LockFileUnreadable(str(lock_path)) from exc
    skills = data.get("skills") if isinstance(data, dict) else None
    if not isinstance(skills, dict):
        raise LockFileUnreadable(str(lock_path))
    # Only well-formed entries count: a hand-edited or repo-committed file
    # mustn't crash installs.
    return {
        name: entry
        for name, entry in skills.items()
        if isinstance(name, str) and isinstance(entry, dict) and isinstance(entry.get("skill_id"), str)
    }


def read_lock(skills_root: Path) -> dict[str, dict[str, Any]]:
    """Lock entries for display; an unreadable file reads as empty."""
    try:
        return _load_lock(skills_root)
    except LockFileUnreadable:
        logger.warning("Ignoring an unreadable skills.lock.json", skills_root=str(skills_root))
        return {}


def installed_entries(skills_root: Path) -> dict[str, dict[str, Any]]:
    """Lock entries whose folder is still there; a folder deleted by hand
    must not keep reporting as installed."""
    return {
        name: entry
        for name, entry in read_lock(skills_root).items()
        if isinstance(entry, dict) and (skills_root / name / "SKILL.md").is_file()
    }


def _workspace_skills_linked(workspace_root: Path) -> bool:
    return any((workspace_root / part).is_symlink() for part in (".cairnly", ".cairnly/skills"))


def skills_root_for(target: Literal["workspace", "global"], workspace_root: Path | None) -> Path:
    """Where Marketplace skills, their staging and lock file go. A cloned repo
    can commit .cairnly or .cairnly/skills as a link; following it would write the
    skill, .staging and skills.lock.json wherever it points."""
    if target == "workspace" and workspace_root is not None:
        if _workspace_skills_linked(workspace_root):
            raise _error(
                422,
                "workspace_skills_link",
                "This project's .cairnly/skills folder is a link, so skills can't be installed into it.",
            )
        return (workspace_root / ".cairnly" / "skills").resolve()
    return (data_dir() / "skills").resolve()


def installed_revisions(workspace_root: Path | None) -> dict[str, dict[str, dict[str, Any]]]:
    """Lock entries of the global and (unless it's a link) the workspace
    skills folder. Read-only: an update interrupted mid-swap is recovered at
    startup (global) or by the next install into that folder (workspace)."""
    result: dict[str, dict[str, dict[str, Any]]] = {
        "global": installed_entries((data_dir() / "skills").resolve()),
        "workspace": {},
    }
    if workspace_root is not None and workspace_root.is_dir() and not _workspace_skills_linked(workspace_root):
        result["workspace"] = installed_entries((workspace_root / ".cairnly" / "skills").resolve())
    return result


def _write_lock(skills_root: Path, skills: dict[str, dict[str, Any]]) -> None:
    _, lock_path = skills_root_paths(skills_root)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = lock_path.with_name(f".{lock_path.name}.{uuid.uuid4().hex}.tmp")
    tmp.write_text(json.dumps({"version": 1, "skills": skills}, indent=2, sort_keys=True), encoding="utf-8")
    try:
        _replace(tmp, lock_path)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def recover_skill_installs(skills_root: Path) -> None:
    """Undo an update interrupted between moving the old folder aside and
    swapping the new one in, then clear leftover staging."""
    staging = _safe_staging(skills_root)
    if not staging.is_dir():
        return
    for entry in staging.iterdir():
        match = _STAGED_RE.match(entry.name)
        # Only touch what an install left behind, and never follow a link out.
        if match is None or entry.is_symlink() or not entry.is_dir():
            continue
        name, kind = match.group(1), match.group(2)
        target = skills_root / name
        if kind == "old" and not target.exists():
            skills_root.mkdir(parents=True, exist_ok=True)
            _replace(entry, target)
            logger.warning("Restored skill after an interrupted update", skill=name)
            continue
        remove_tree_quietly(entry)


def _safe_staging(skills_root: Path) -> Path:
    """The staging dir, with a symlink in its place removed (a cloned repo
    could commit .cairnly/.staging pointing anywhere)."""
    staging, _ = skills_root_paths(skills_root)
    if staging.is_symlink():
        staging.unlink()
        logger.warning("Removed a symlink in place of the skills staging dir", path=str(staging))
    return staging


def _marketplace_error_code(response: httpx2.Response) -> str | None:
    """Marketplace's own code, from the CairnlyService envelope
    ({"error": {"details": {"code": ...}}}) or a plain {"detail": {...}}."""
    try:
        body = response.json()
    except ValueError:
        return None
    if not isinstance(body, dict):
        return None
    error = body.get("error")
    if isinstance(error, dict) and isinstance(error.get("details"), dict):
        code = error["details"].get("code")
        if isinstance(code, str):
            return code
    detail = body.get("detail")
    if isinstance(detail, dict) and isinstance(detail.get("code"), str):
        return detail["code"]
    return None


def marketplace_install_error(response: httpx2.Response, display_name: str) -> HTTPException:
    code = _marketplace_error_code(response)
    if response.status_code == 404 or code == "skill_not_available":
        return _error(404, "skill_not_available", f"{display_name} isn't available in the Marketplace.")
    if response.status_code == 426 or code == "client_upgrade_required":
        return _error(426, "client_upgrade_required", "Update Cairnly to install skills.")
    if response.status_code in (401, 403):
        return _error(response.status_code, "upstream_unauthorized", "Sign in to Cairnly to install skills.")
    # Anything else is unexpected: keep what the Marketplace said in the log,
    # since the message below can't carry it.
    logger.warning(
        "marketplace_install_unexpected_status",
        status_code=response.status_code,
        code=code,
        body=response.text[:500],
    )
    if 400 <= response.status_code < 500 and response.status_code not in (408, 409, 429):
        # The Marketplace is up but refused the request (e.g. a 422 from one
        # that doesn't support this install yet); retrying won't help. Timeouts,
        # conflicts and rate limits do clear up, so those stay "try again".
        return _error(
            502,
            "marketplace_rejected_install",
            f"The Marketplace couldn't install {display_name} (error {response.status_code}). "
            "Contact your admin if this keeps happening.",
        )
    return _error(503, "marketplace_unavailable", "Marketplace is unavailable right now. Try again in a moment.")


async def _resolve(gateway: GatewayProxy, skill_id: str, display_name: str) -> dict[str, Any]:
    try:
        descriptor = await gateway.request_json(
            method="POST",
            path="/v1/store/skills/resolve-install",
            json_body={"skill_id": skill_id, "supported_install_types": list(SUPPORTED_INSTALL_TYPES)},
        )
    except httpx2.HTTPStatusError as exc:
        raise marketplace_install_error(exc.response, display_name) from exc
    except GatewayProxyError as exc:
        if exc.status_code == 401:
            raise
        raise _error(503, "marketplace_unavailable", "Marketplace is unavailable right now. Try again in a moment.") from exc
    except ValueError as exc:  # a 2xx body that isn't JSON
        raise _error(503, "marketplace_unavailable", "Marketplace is unavailable right now. Try again in a moment.") from exc
    if (
        not isinstance(descriptor, dict)
        or descriptor.get("install_type") not in SUPPORTED_INSTALL_TYPES
        or descriptor.get("skill_id") != skill_id
        or not isinstance(descriptor.get("revision_id"), str)
        or not descriptor["revision_id"]
    ):
        raise _invalid_descriptor()
    return descriptor


def _gitlab_hosts() -> frozenset[str]:
    """The configured GitLab instance: the only host the GitLab token is sent to."""
    from local_runtime.mr_hub.gitlab_pat_store import resolve_default_gitlab_url

    host = urlsplit(resolve_default_gitlab_url()).hostname
    return frozenset({host.lower()}) if host else frozenset()


def _archive_location(upstream: dict[str, Any]) -> tuple[str, dict[str, str], dict[str, str], str]:
    """(url, query params, headers, where) for the pinned archive. Only our
    allowlisted hosts are contacted, and only at a full commit id."""
    kind, host = str(upstream.get("kind") or ""), str(upstream.get("host") or "").lower()
    repo, commit = str(upstream.get("repo") or ""), str(upstream.get("commit_sha") or "")
    if not _COMMIT_RE.match(commit) or not repo or ".." in repo.split("/"):
        raise _invalid_descriptor()
    if kind == "github_repo":
        url = str(upstream.get("archive_url") or "")
        if url != f"https://{_GITHUB_ARCHIVE_HOST}/{repo}/tar.gz/{commit}":
            raise _invalid_descriptor()
        return url, {}, {"User-Agent": "cairnly-runtime"}, "GitHub"
    if kind == "gitlab_project" and host in _gitlab_hosts():
        project = str(upstream.get("project_id") or "")
        if project != quote(repo, safe=""):
            raise _invalid_descriptor()
        url = f"https://{host}/api/v4/projects/{project}/repository/archive.tar.gz"
        params = {"sha": commit}
        if upstream.get("source_path"):
            params["path"] = str(upstream["source_path"])
        return url, params, {"Accept": "application/gzip", "User-Agent": "cairnly-runtime"}, "GitLab"
    raise _error(502, "invalid_descriptor", "Marketplace returned a download location that isn't allowed")


async def _download_pinned(upstream: dict[str, Any], display_name: str, gitlab_token: str) -> bytes:
    url, params, headers, where = _archive_location(upstream)
    if where == "GitLab":
        if not gitlab_token.strip():
            raise _error(503, "upstream_unauthorized", f"Couldn't download {display_name}: no GitLab token is configured.")
        token = gitlab_token.strip()
        headers = {**headers, **({"Authorization": token} if token.lower().startswith("bearer ") else {"PRIVATE-TOKEN": token})}
    unreachable = _error(
        503,
        "upstream_unreachable",
        f"Couldn't reach {where} to download {display_name}. Check your connection and try again.",
    )
    try:
        # No redirects: the archive host is pinned, and a token never travels on.
        async with make_http_client(timeout=httpx2.Timeout(20.0, read=60.0), follow_redirects=False) as client:
            async with client.stream("GET", url, params=params, headers=headers) as response:
                if response.status_code in (404, 410):
                    raise _error(410, "upstream_gone", f"{display_name} is no longer available from its source.")
                if response.status_code in (401, 403):
                    raise _error(
                        403,
                        "upstream_unauthorized",
                        f"Your Cairnly can't read {display_name}'s {where} project. Ask an admin to check its access.",
                    )
                if response.status_code >= 300:
                    raise unreachable
                chunks: list[bytes] = []
                received = 0
                async for chunk in response.aiter_bytes():
                    received += len(chunk)
                    if received > MAX_ARCHIVE_BYTES:
                        raise _error(502, "archive_too_large", f"{display_name} is larger than the allowed download size")
                    chunks.append(chunk)
                return b"".join(chunks)
    except httpx2.HTTPError as exc:
        raise unreachable from exc


def _mismatch(display_name: str) -> HTTPException:
    return _error(409, "content_mismatch", f"{display_name} didn't match the approved version, so it wasn't installed.")


def _read_files(data: bytes, source_path: str, gitlab: bool) -> SkillArchiveContents:
    try:
        return read_skill_archive(io.BytesIO(data), source_path=source_path, strip_root=True, compressed_size=len(data))
    except SkillArchiveError as exc:
        # A path-filtered GitLab archive may put the folder at its root.
        if not gitlab or not source_path or exc.code != "missing_skill_md":
            raise
        return read_skill_archive(io.BytesIO(data), strip_root=True, compressed_size=len(data))


def _archive_ref(descriptor: dict[str, Any]) -> dict[str, Any]:
    """Our copy's archive reference, checked: only the gateway path for this
    very revision is fetched, and only an archive this size and hash is kept."""
    archive = descriptor.get("archive")
    if not isinstance(archive, dict):
        raise _invalid_descriptor()
    path, size = archive.get("path"), archive.get("size")
    expected_path = f"/v1/store/skill-revisions/{quote(descriptor['revision_id'], safe='')}/archive"
    if (
        path != expected_path
        or not _SHA256_RE.match(str(archive.get("sha256") or ""))
        or not str(archive.get("content_digest") or "").startswith("sha256:")
        or not isinstance(size, int)
        or isinstance(size, bool)
        or not 0 < size <= MAX_ARCHIVE_BYTES
    ):
        raise _invalid_descriptor()
    return archive


async def _download_copy(gateway: GatewayProxy, archive: dict[str, Any], display_name: str) -> bytes:
    unavailable = _error(503, "marketplace_unavailable", "Marketplace is unavailable right now. Try again in a moment.")
    try:
        return await gateway.request_bytes(path=archive["path"], max_bytes=archive["size"])
    except httpx2.HTTPStatusError as exc:
        raise marketplace_install_error(exc.response, display_name) from exc
    except GatewayProxyError as exc:
        if exc.status_code == 401:
            raise
        if exc.code == "response_too_large":
            # Larger than Marketplace said: not the archive that was approved.
            raise _mismatch(display_name) from exc
        raise unavailable from exc


async def _fetch_copy(gateway: GatewayProxy, descriptor: dict[str, Any], display_name: str) -> Sequence[SkillFile]:
    archive = _archive_ref(descriptor)
    data = await _download_copy(gateway, archive, display_name)
    if len(data) != archive["size"] or hashlib.sha256(data).hexdigest() != archive["sha256"]:
        raise _mismatch(display_name)
    try:
        # Our copy holds just the skill folder's files, with no wrapper folder.
        contents = await asyncio.to_thread(
            read_skill_archive, io.BytesIO(data), source_path="", strip_root=False, compressed_size=len(data)
        )
    except SkillArchiveError as exc:
        raise _error(422, "invalid_skill_archive", f"{display_name} has an invalid archive: {exc}") from exc
    if await asyncio.to_thread(content_digest, contents.files) != archive["content_digest"]:
        raise _mismatch(display_name)
    return contents.files


async def _fetch_files(descriptor: dict[str, Any], display_name: str, gitlab_token: str) -> Sequence[SkillFile]:
    upstream = descriptor.get("upstream")
    if not isinstance(upstream, dict):
        raise _invalid_descriptor()
    expected = str(upstream.get("content_digest") or "")
    if not expected.startswith("sha256:"):
        raise _invalid_descriptor()
    data = await _download_pinned(upstream, display_name, gitlab_token)
    try:
        contents = await asyncio.to_thread(
            _read_files, data, str(upstream.get("source_path") or ""), upstream.get("kind") == "gitlab_project"
        )
    except SkillArchiveError as exc:
        raise _error(422, "invalid_skill_archive", f"{display_name} has an invalid archive: {exc}") from exc
    if await asyncio.to_thread(content_digest, contents.files) != expected:
        raise _mismatch(display_name)
    return contents.files


def new_staged_folder(skills_root: Path, install_name: str) -> Path:
    """An empty folder in the staging dir to build ``install_name`` in, then
    hand to ``swap_staged_into_place``. Call with ``root_lock`` held: the
    next install's recovery clears staging."""
    staging = _safe_staging(skills_root)
    staging.mkdir(parents=True, exist_ok=True)
    staged = staging / f"{install_name}.new-{uuid.uuid4().hex[:8]}"
    staged.mkdir()
    return staged


def swap_staged_into_place(staged: Path, skills_root: Path, install_name: str) -> None:
    """Replace ``skills_root/install_name`` with ``staged`` in one rename, so
    the skills watcher sees one change and a failure keeps the old folder."""
    skills_root.mkdir(parents=True, exist_ok=True)
    target = skills_root / install_name
    old = staged.with_name(f"{install_name}{_OLD_MARKER}{uuid.uuid4().hex[:8]}")
    if target.exists():
        _replace(target, old)
    try:
        _replace(staged, target)
    except OSError:
        if old.exists() and not target.exists():
            _replace(old, target)
        raise
    remove_tree_quietly(old)


def _swap_into_place(files: Sequence[SkillFile], skills_root: Path, install_name: str) -> None:
    staged = new_staged_folder(skills_root, install_name)
    try:
        extract_to_directory(files, staged)
        swap_staged_into_place(staged, skills_root, install_name)
    finally:
        remove_tree_quietly(staged)


async def install_reviewed_skill(
    gateway: GatewayProxy,
    *,
    skill_id: str,
    display_name: str,
    skills_root: Path,
    gitlab_token: str,
    replace_unowned: bool = False,
) -> tuple[Path, list[str], dict[str, Any]]:
    """Resolve, verify and install; returns (installed path, files, descriptor).

    ``replace_unowned``: the user confirmed replacing a folder of this name
    that skills.lock.json doesn't attribute to any skill (installed before
    reviewed installs, or by hand). A folder the lock gives to another skill
    is never replaced.
    """
    descriptor = await _resolve(gateway, skill_id, display_name)
    install_name = str(descriptor.get("install_name") or "")
    if len(install_name) > 64 or not _SKILL_NAME_RE.match(install_name):
        raise _invalid_descriptor()
    shown_name = str(descriptor.get("display_name") or display_name)
    target = skills_root / install_name

    unreadable = _error(
        409,
        "lock_file_unreadable",
        f"Couldn't read skills.lock.json next to {skills_root.name}. Fix or delete it, then try again.",
    )

    taken = _error(
        409,
        "skill_name_taken",
        f"A different skill named {install_name} is already installed here. Remove it first to install this one.",
    )
    unowned = _error(
        409,
        "unowned_copy_present",
        f"A copy of {install_name} that wasn't installed from the Marketplace is already here. "
        f"To replace it with the approved version, open {shown_name} in the Store and choose \"Use approved version\".",
    )

    def _conflict() -> HTTPException | None:
        try:
            owner = _load_lock(skills_root).get(install_name)
        except LockFileUnreadable as exc:
            raise unreadable from exc
        if not target.exists():
            return None
        if owner is None:
            return None if replace_unowned else unowned
        return None if owner.get("skill_id") == descriptor["skill_id"] else taken

    # Checked before downloading to save the work, and again under the lock.
    if (conflict := _conflict()) is not None:
        raise conflict
    if descriptor["install_type"] == "marketplace_archive":
        files = await _fetch_copy(gateway, descriptor, shown_name)
    else:
        files = await _fetch_files(descriptor, shown_name, gitlab_token)

    async with root_lock(skills_root):
        await asyncio.to_thread(recover_skill_installs, skills_root)
        if (conflict := _conflict()) is not None:
            raise conflict
        failed = _error(500, "install_failed", f"Couldn't install {shown_name}; any previous version was kept.")
        try:
            skills = _load_lock(skills_root)
        except LockFileUnreadable as exc:
            raise unreadable from exc
        previous = skills.get(install_name)
        # Claim the folder before it changes, keeping the old revision, so a
        # crash or failed lock write after the swap can't leave a folder that
        # later installs of this same skill refuse as someone else's.
        skills[install_name] = {**(previous or {}), "skill_id": descriptor["skill_id"]}
        try:
            await asyncio.to_thread(_write_lock, skills_root, skills)
            await asyncio.to_thread(_swap_into_place, files, skills_root, install_name)
        except Exception as exc:  # any failure keeps the previous version
            logger.warning("Skill install failed while swapping", skill=install_name, exc_info=True)
            if previous is None:
                skills.pop(install_name, None)
            else:
                skills[install_name] = previous
            with contextlib.suppress(OSError):
                await asyncio.to_thread(_write_lock, skills_root, skills)
            raise failed from exc

        source = descriptor["archive"] if descriptor["install_type"] == "marketplace_archive" else descriptor["upstream"]
        skills[install_name] = {
            "skill_id": descriptor["skill_id"],
            "revision_id": descriptor["revision_id"],
            # Our copy has no commit of its own; the digest identifies it.
            "commit_sha": source.get("commit_sha"),
            "content_digest": source.get("content_digest"),
            "installed_at": datetime.now(UTC).isoformat(),
        }
        try:
            await asyncio.to_thread(_write_lock, skills_root, skills)
        except OSError:
            # The files are live and owned; the Store just shows Update until
            # the next successful install records the revision.
            logger.warning("Couldn't record installed skill revision", skill=install_name, exc_info=True)

    return target, [str(target / f.path) for f in files], descriptor
