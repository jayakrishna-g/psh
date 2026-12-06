"""Skills routes.

Two endpoints:

* ``GET /api/skills`` — list installed skills visible to the agent for a
  workspace (or just the global ones if no workspace_id is supplied).
  Powers the chat composer's ``/`` slash picker.
* ``POST /api/skills/install`` — install a skill from a ``skills.sh``-style
  ``owner/repo@skill-name`` reference into either the workspace
  (``<workspace>/.cairnly/skills/<name>/``) or the global location
  (``~/.cairnly/skills/<name>/``). We do not write into ``.agents/skills/`` —
  that path is shared with other agents and belongs to a cross-agent
  installer like ``npx skills add``.

Vercel's ``skills`` CLI installs SKILL folders into project-relative
``.<agent>/skills/`` directories with no flag to override the destination.
Rather than shelling out, we download the repo's codeload archive (no GitHub
API calls), take the skill folder out of it, and swap it into place from
staging in one rename. Only when the archive is too large (or codeload
fails) do we walk the repo via the GitHub Contents API instead.

Skills selected by ``data/runtime-bundle.json`` are exposed as read-only
defaults. Bundled directories come last in discovery order so their known-good
payloads take precedence over installed skills with the same name.
"""

from __future__ import annotations

import asyncio
import io
import re
import shutil
import tarfile
import tempfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import quote

import httpx2
import structlog
from fastapi import APIRouter, HTTPException
from local_runtime.deps import GatewayProxyDep, SettingsDep, WorkspaceRegistryDep, WorkspaceStoreDep
from local_runtime.network.http import make_http_client
from local_runtime.schemas.skills import (
    InstallSkillRequest,
    InstallSkillResponse,
    SkillInfo,
)
from local_runtime.settings import data_dir
from local_runtime.skills.aif_archive import AifArchiveClient, AifArchiveError
from local_runtime.skills.bundled import bundled_skill_directories, is_bundled_skill_path
from local_runtime.skills.reviewed_install import (
    MAX_ARCHIVE_BYTES,
    LockFileUnreadable,
    _load_lock,
    _write_lock,
    install_reviewed_skill,
    installed_revisions,
    marketplace_install_error,
    new_staged_folder,
    recover_skill_installs,
    remove_tree_quietly,
    root_lock,
    skills_root_for,
    swap_staged_into_place,
)
from local_runtime.skills.toolset import build_skills_toolset
from local_runtime.workspace.watch import ConfigChangeKind
from pydantic_ai_skills import SkillsToolset
from cairnly_sdk.skills import (
    SkillArchiveError,
    SkillArchiveLimits,
    extract_to_directory,
    read_skill_archive,
)

if TYPE_CHECKING:
    from collections.abc import Sequence

    from cairnly_sdk.skills.archive import SkillFile

# agentskills.io name rule: 1-64 chars, lowercase letters/digits/hyphens,
# no leading/trailing hyphen, no consecutive hyphens. Same regex enforced by
# the spec's `skills-ref validate` CLI.
_SKILL_NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9]|-(?!-))*[a-z0-9]$|^[a-z0-9]$")

logger = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/skills", tags=["skills"])

_GITHUB_API = "https://api.github.com"
_GITHUB_ARCHIVE = "https://codeload.github.com"
_GITHUB_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")
_SKILL_FOLDER_HINTS = ("skills", "agent-skills", ".")


# ---------------------------------------------------------------------------
# GET /api/skills
# ---------------------------------------------------------------------------


def _global_skill_dirs() -> list[Path]:
    candidates = [
        Path.home() / ".agents" / "skills",
        data_dir() / "skills",
        *bundled_skill_directories(),
    ]
    return [p.resolve() for p in candidates if p is not None and p.is_dir()]


def _workspace_skill_dirs(workspace_root: Path) -> list[Path]:
    candidates = [
        Path.home() / ".agents" / "skills",
        data_dir() / "skills",
        workspace_root / ".agents" / "skills",
        workspace_root / ".cairnly" / "skills",
        *bundled_skill_directories(),
    ]
    return [p.resolve() for p in candidates if p is not None and p.is_dir()]


def _scope_for_path(
    source_path: Path | None,
    workspace_root: Path | None,
) -> Literal["workspace", "global", "default", "unknown"]:
    if source_path is None:
        return "unknown"
    if is_bundled_skill_path(source_path):
        return "default"
    try:
        if workspace_root is not None:
            source_path.relative_to(workspace_root)
            return "workspace"
    except ValueError:
        pass
    # The global skills folder counts even when the data dir isn't under
    # $HOME (a custom CAIRNLY_HOME), so its installs still show their updates.
    if source_path.is_relative_to((data_dir() / "skills").resolve()):
        return "global"
    home = Path.home()
    try:
        source_path.relative_to(home)
        return "global"
    except ValueError:
        return "unknown"


def _serialize_skills(toolset: SkillsToolset, workspace_root: Path | None) -> list[SkillInfo]:
    out: list[SkillInfo] = []
    for skill in toolset.skills.values():
        source_path: Path | None = None
        uri = skill.uri or ""
        if uri and not uri.startswith("skill://"):
            try:
                source_path = Path(uri).resolve()
            except (OSError, ValueError):
                source_path = None
        out.append(
            SkillInfo(
                name=skill.name,
                description=skill.description,
                source_path=str(source_path) if source_path else None,
                scope=_scope_for_path(source_path, workspace_root),
            )
        )
    out.sort(key=lambda s: s.name)
    return out


@router.get("", response_model=list[SkillInfo], operation_id="list_skills")
async def list_skills(
    registry: WorkspaceRegistryDep,
    store: WorkspaceStoreDep,
    workspace_id: str | None = None,
) -> list[SkillInfo]:
    """Return skills visible to the agent for *workspace_id*.

    If *workspace_id* is omitted (or no workspace is cached under that id),
    global and bundled-default skills are returned from a transient
    ``SkillsToolset``.
    """
    # Discovery and path resolution touch every skill folder: off the loop.
    if workspace_id:
        workspace = await registry.get(workspace_id)
        # One read: a reload may replace (or clear) the toolset at any time.
        toolset = workspace.capabilities.skills_toolset if workspace is not None else None
        if workspace is not None and toolset is not None:
            return await asyncio.to_thread(_serialize_skills, toolset, workspace.workspace_root)
        workspace_root: Path | None = None
        if workspace is not None:
            workspace_root = workspace.workspace_root
        else:
            try:
                row = await store.get(workspace_id)
                workspace_root = await asyncio.to_thread(
                    lambda: Path(row.workspace_root).expanduser().resolve()
                )
            except KeyError:
                workspace_root = None
        if workspace_root is not None:
            return await asyncio.to_thread(_list_transient_skills, workspace_root)
    return await asyncio.to_thread(_list_transient_skills, None)


def _list_transient_skills(workspace_root: Path | None) -> list[SkillInfo]:
    """Skills a workspace (or, with no root, any chat) would see, without a workspace."""
    dirs = _workspace_skill_dirs(workspace_root) if workspace_root is not None else _global_skill_dirs()
    if not dirs:
        return []
    return _serialize_skills(build_skills_toolset(dirs), workspace_root=workspace_root)


# ---------------------------------------------------------------------------
# POST /api/skills/install
# ---------------------------------------------------------------------------


def _parse_repo_id(vercel_repo: str) -> tuple[str, str, str]:
    """``owner/repo@skill-name`` → (owner, repo, skill_name).

    Validates ``skill_name`` against the agentskills.io spec so we can't be
    tricked into writing outside the skills directory (e.g. ``owner/repo@../foo``).
    """
    if "@" not in vercel_repo or "/" not in vercel_repo.split("@", 1)[0]:
        raise HTTPException(
            status_code=422,
            detail=f"Invalid vercel_repo '{vercel_repo}', expected 'owner/repo@skill-name'",
        )
    owner_repo, skill_name = vercel_repo.split("@", 1)
    owner, repo = owner_repo.split("/", 1)
    if not owner or not repo or not skill_name:
        raise HTTPException(status_code=422, detail=f"Invalid vercel_repo '{vercel_repo}'")
    if len(skill_name) > 64 or not _SKILL_NAME_RE.match(skill_name):
        raise HTTPException(
            status_code=422,
            detail=(
                f"Invalid skill name '{skill_name}': must be 1-64 lowercase "
                "letters / digits / hyphens, no leading or trailing hyphen, "
                "and no consecutive hyphens."
            ),
        )
    return owner, repo, skill_name


def _parse_community_repo_id(item_id: str) -> tuple[str, str, str, str | None]:
    """Parse a community skills.sh id into a GitHub owner/repo/skill tuple.

    The public skills.sh leaderboard returns ids as ``owner/repo/skill-name``.
    Older callers may still pass the Vercel-style ``owner/repo@skill-name``.
    If a future caller already has the full repo path, ``owner/repo/path/to/skill``
    is accepted and used as a direct path hint.
    """
    if "@" in item_id:
        owner, repo, skill_name = _parse_repo_id(item_id)
        return owner, repo, skill_name, None

    parts = item_id.strip("/").split("/")
    if len(parts) < 3 or not all(parts):
        raise HTTPException(
            status_code=422,
            detail=(
                f"Community skill '{item_id}' is not installable from GitHub. "
                "Expected 'owner/repo/skill-name'."
            ),
        )
    owner, repo, *path_parts = parts
    skill_name = path_parts[-1]
    if len(skill_name) > 64 or not _SKILL_NAME_RE.match(skill_name):
        raise HTTPException(
            status_code=422,
            detail=(
                f"Invalid skill name '{skill_name}': must be 1-64 lowercase "
                "letters / digits / hyphens, no leading or trailing hyphen, "
                "and no consecutive hyphens."
            ),
        )
    if any(part in {"", ".", ".."} for part in path_parts):
        raise HTTPException(status_code=422, detail=f"Refusing unsafe community skill path: {item_id}")
    hinted_path = "/".join(path_parts) if len(path_parts) > 1 else None
    return owner, repo, skill_name, hinted_path


def _validate_skill_name(skill_name: str) -> str:
    if len(skill_name) > 64 or not _SKILL_NAME_RE.match(skill_name):
        raise HTTPException(
            status_code=422,
            detail=(
                f"Invalid skill name '{skill_name}': must be 1-64 lowercase "
                "letters / digits / hyphens, no leading or trailing hyphen, "
                "and no consecutive hyphens."
            ),
        )
    return skill_name


def _require_workspace(workspace_root: str | None) -> Path:
    if not workspace_root or not workspace_root.strip():
        raise HTTPException(status_code=422, detail="workspace_root is required for workspace install")
    resolved = Path(workspace_root).expanduser().resolve()
    if not resolved.exists() or not resolved.is_dir():
        raise HTTPException(status_code=404, detail=f"Workspace not found: {resolved}")
    return resolved


def _skills_base(target: Literal["workspace", "global"], workspace_root: str | None) -> Path:
    """Where Marketplace skills, their staging and lock file go; a linked
    .cairnly or .cairnly/skills is refused."""
    workspace = _require_workspace(workspace_root) if target == "workspace" else None
    return skills_root_for(target, workspace)


def _resolve_dest(target: Literal["workspace", "global"], workspace_root: str | None, skill_name: str) -> Path:
    """Resolve the install destination and verify it stays inside the
    expected skills root. Defence-in-depth on top of ``_parse_repo_id``'s
    name validation — if a future caller bypasses that, we still refuse to
    write outside the skill directory.
    """
    base = _skills_base(target, workspace_root)
    dest = (base / skill_name).resolve()
    try:
        dest.relative_to(base)
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Skill name '{skill_name}' resolves outside the skills directory.",
        ) from exc
    return dest


async def _list_dir(client: httpx2.AsyncClient, owner: str, repo: str, path: str) -> list[dict[str, Any]] | None:
    url = f"{_GITHUB_API}/repos/{owner}/{repo}/contents/{path}"
    res = await client.get(url)
    if res.status_code == 404:
        return None
    if res.status_code != 200:
        raise HTTPException(
            status_code=502,
            detail=f"GitHub API failed for {owner}/{repo}:{path} ({res.status_code})",
        )
    body = res.json()
    if isinstance(body, dict):
        return [body]
    return body if isinstance(body, list) else []


async def _repo_default_branch(client: httpx2.AsyncClient, owner: str, repo: str) -> str:
    url = f"{_GITHUB_API}/repos/{owner}/{repo}"
    res = await client.get(url)
    if res.status_code != 200:
        raise HTTPException(
            status_code=502,
            detail=f"GitHub API failed for {owner}/{repo} metadata ({res.status_code})",
        )
    body = res.json()
    if isinstance(body, dict) and isinstance(body.get("default_branch"), str):
        branch = body["default_branch"].strip()
        if branch:
            return branch
    return "main"


async def _list_recursive_tree(client: httpx2.AsyncClient, owner: str, repo: str) -> list[dict[str, Any]]:
    branch = await _repo_default_branch(client, owner, repo)
    url = f"{_GITHUB_API}/repos/{owner}/{repo}/git/trees/{quote(branch, safe='')}"
    res = await client.get(url, params={"recursive": "1"})
    if res.status_code == 404 and branch != "main":
        res = await client.get(f"{_GITHUB_API}/repos/{owner}/{repo}/git/trees/main", params={"recursive": "1"})
    if res.status_code != 200:
        raise HTTPException(
            status_code=502,
            detail=f"GitHub API failed for {owner}/{repo} recursive tree ({res.status_code})",
        )
    body = res.json()
    if isinstance(body, dict) and body.get("truncated"):
        logger.warning("GitHub recursive tree was truncated", owner=owner, repo=repo)
    tree = body.get("tree") if isinstance(body, dict) else None
    return tree if isinstance(tree, list) else []


def _candidate_skill_paths_from_tree(tree: list[dict[str, Any]], skill_name: str) -> list[str]:
    candidates: set[str] = set()
    for entry in tree:
        if entry.get("type") != "blob":
            continue
        path = entry.get("path")
        if not isinstance(path, str):
            continue
        parsed = PurePosixPath(path)
        if parsed.name != "SKILL.md" or parsed.parent.name != skill_name:
            continue
        candidates.add(str(parsed.parent))

    def rank(path: str) -> tuple[int, int, str]:
        parts = PurePosixPath(path).parts
        if len(parts) == 2 and parts[0] in {"skills", "agent-skills"}:
            bucket = 0
        elif len(parts) >= 2 and parts[0] in {"skills", "agent-skills"}:
            bucket = 1
        elif len(parts) == 1:
            bucket = 2
        else:
            bucket = 3
        return bucket, len(parts), path

    return sorted(candidates, key=rank)


async def _resolve_skill_path(
    client: httpx2.AsyncClient, owner: str, repo: str, skill_name: str,
) -> tuple[str, list[dict[str, Any]]]:
    """Find which folder in the repo holds the skill.

    Tries ``skills/<name>/`` then ``agent-skills/<name>/`` then ``<name>/``.
    """
    for hint in _SKILL_FOLDER_HINTS:
        candidate = f"{hint}/{skill_name}".lstrip("./")
        entries = await _list_dir(client, owner, repo, candidate)
        if entries:
            return candidate, entries
    if skill_name == repo:
        root_entries = await _list_dir(client, owner, repo, "")
        if root_entries and any(entry.get("name") == "SKILL.md" for entry in root_entries):
            return ".", root_entries
    for candidate in _candidate_skill_paths_from_tree(await _list_recursive_tree(client, owner, repo), skill_name):
        entries = await _list_dir(client, owner, repo, candidate)
        if entries:
            return candidate, entries
    raise HTTPException(
        status_code=404,
        detail=f"Skill '{skill_name}' not found in {owner}/{repo}",
    )


async def _download_tree(
    client: httpx2.AsyncClient,
    owner: str,
    repo: str,
    src_path: str,
    entries: list[dict[str, Any]],
    dest: Path,
) -> list[str]:
    """Recursively copy a GitHub directory into ``dest``."""
    dest.mkdir(parents=True, exist_ok=True)
    written: list[str] = []
    for entry in entries:
        kind = entry.get("type")
        name = entry.get("name")
        if not name:
            continue
        target = dest / name
        if kind == "file":
            download_url = entry.get("download_url")
            if not download_url:
                continue
            res = await client.get(download_url)
            if res.status_code != 200:
                # A partial skill must never be swapped in over the old one.
                logger.warning("Skill file download failed", url=download_url, status=res.status_code)
                raise HTTPException(
                    status_code=502,
                    detail=f"Couldn't download {src_path}/{name} from {owner}/{repo} ({res.status_code})",
                )
            target.write_bytes(res.content)
            written.append(str(target))
        elif kind == "dir":
            sub_path = name if src_path == "." else f"{src_path}/{name}"
            sub_entries = await _list_dir(client, owner, repo, sub_path)
            if sub_entries is None:
                raise HTTPException(status_code=502, detail=f"Couldn't list {sub_path} in {owner}/{repo}")
            written.extend(
                await _download_tree(client, owner, repo, sub_path, sub_entries, target)
            )
    return written


async def _download_repo_archive(owner: str, repo: str) -> bytes | None:
    """The repo's default branch as one codeload archive (not the rate-limited
    GitHub API). None when it can't be used (too large, or codeload failed),
    so the caller falls back to the per-file walk."""
    url = f"{_GITHUB_ARCHIVE}/{owner}/{repo}/tar.gz/HEAD"
    try:
        async with make_http_client(timeout=httpx2.Timeout(20.0, read=60.0), follow_redirects=False) as client:
            async with client.stream("GET", url, headers={"User-Agent": "cairnly-runtime"}) as response:
                if response.status_code == 404:
                    raise HTTPException(status_code=404, detail=f"{owner}/{repo} wasn't found on GitHub")
                if response.status_code != 200:
                    logger.warning("GitHub archive download failed", repo=f"{owner}/{repo}", status=response.status_code)
                    return None
                chunks: list[bytes] = []
                received = 0
                async for chunk in response.aiter_bytes():
                    received += len(chunk)
                    if received > MAX_ARCHIVE_BYTES:
                        logger.warning("GitHub archive is too large", repo=f"{owner}/{repo}", limit=MAX_ARCHIVE_BYTES)
                        return None
                    chunks.append(chunk)
                return b"".join(chunks)
    except httpx2.HTTPError as exc:
        logger.warning("GitHub archive download failed", repo=f"{owner}/{repo}", error=repr(exc))
        return None


@dataclass
class _ArchiveScan:
    skill_folders: set[str]  # folders that directly hold a SKILL.md ("" is the repo root)
    folders: set[str]  # every folder that holds a file, at any depth
    unsafe: list[list[str]]  # entries that would escape the folder (absolute, "..")


def _scan_repo_archive(data: bytes) -> _ArchiveScan:
    """Names only, below the archive's wrapper folder; the chosen folder is
    then read and validated by the shared reader."""
    limits = SkillArchiveLimits()
    scan = _ArchiveScan(set(), set(), [])
    total = 0
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r|gz") as archive:
            for index, member in enumerate(archive):
                total += max(member.size, 0)
                if index >= limits.max_scan_entries or total > limits.max_total_uncompressed_bytes:
                    raise SkillArchiveError("archive_too_large", "Archive expands beyond the allowed size")
                parts = [part for part in member.name.split("/") if part not in ("", ".")][1:]
                if member.name.startswith("/") or ".." in parts or "\\" in member.name or "\x00" in member.name:
                    scan.unsafe.append([part for part in parts if part != ".."])
                    continue
                if not parts or member.isdir() or ".git" in parts:
                    continue
                for depth in range(len(parts)):
                    scan.folders.add("/".join(parts[:depth]))
                if member.isreg() and parts[-1] == "SKILL.md":
                    scan.skill_folders.add("/".join(parts[:-1]))
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise SkillArchiveError("invalid_archive", f"Archive could not be read: {exc}") from exc
    return scan


def _skill_folder_in_archive(scan: _ArchiveScan, repo: str, skill_name: str, hinted_path: str | None) -> str | None:
    """Same matching rules as ``_resolve_skill_path``: the hinted path, else
    ``skills/<name>``, ``agent-skills/<name>``, ``<name>`` (any existing
    folder, as before), the repo root when the skill is named after the repo
    and has a SKILL.md there, then any ``<name>`` folder with one, best first."""
    if hinted_path:
        hinted = hinted_path.strip("/")
        return hinted if hinted in scan.folders else None
    hints = [f"{hint}/{skill_name}".lstrip("./") for hint in _SKILL_FOLDER_HINTS]
    found = next((candidate for candidate in hints if candidate in scan.folders), None)
    if found is not None:
        return found
    if skill_name == repo and "" in scan.skill_folders:
        return ""
    candidates = _candidate_skill_paths_from_tree(
        [{"type": "blob", "path": f"{folder}/SKILL.md"} for folder in scan.skill_folders if folder], skill_name
    )
    return candidates[0] if candidates else None


def _read_github_skill(data: bytes, owner: str, repo: str, skill_name: str, hinted_path: str | None) -> Sequence[SkillFile] | None:
    """The skill's validated files from a repo archive; None when the archive
    can't be used and the per-file walk should install it as before."""
    repo_id = f"{owner}/{repo}"
    try:
        scan = _scan_repo_archive(data)
    except SkillArchiveError as exc:
        logger.warning("GitHub archive unusable, falling back to the API walk", repo=repo_id, code=exc.code, error=str(exc))
        return None
    folder = _skill_folder_in_archive(scan, repo, skill_name, hinted_path)
    if folder is None:
        where = f"Skill path '{hinted_path}'" if hinted_path else f"Skill '{skill_name}'"
        raise HTTPException(status_code=404, detail=f"{where} not found in {owner}/{repo}")
    prefix = [part for part in folder.split("/") if part]
    if any(parts[: len(prefix)] == prefix for parts in scan.unsafe):
        # The only thing still refused: a path that would land outside the folder.
        raise HTTPException(status_code=422, detail=f"{skill_name} can't be installed: it has an unsafe file path")
    try:
        contents = read_skill_archive(io.BytesIO(data), source_path=folder, strip_root=True, compressed_size=len(data))
    except SkillArchiveError as exc:
        # The shared reader is stricter than legacy installs ever were (sizes,
        # file count, symlinks, Windows names, a folder without SKILL.md); these
        # unreviewed skills keep installing through the walk.
        logger.warning("GitHub skill refused by the archive reader, falling back to the API walk",
                       repo=repo_id, folder=folder, code=exc.code, error=str(exc))
        return None
    return contents.files


async def _fetch_github_skill(owner: str, repo: str, skill_name: str, hinted_path: str | None, workdir: Path) -> None:
    """Write a GitHub skill folder into ``workdir``: from one codeload archive,
    or file by file through the GitHub API when the archive can't be used."""
    if not (_GITHUB_NAME_RE.match(owner) and _GITHUB_NAME_RE.match(repo)) or {owner, repo} & {".", ".."}:
        raise HTTPException(status_code=422, detail=f"Invalid GitHub repository '{owner}/{repo}'")
    data = await _download_repo_archive(owner, repo)
    files = await asyncio.to_thread(_read_github_skill, data, owner, repo, skill_name, hinted_path) if data else None
    if files is not None:
        await asyncio.to_thread(extract_to_directory, files, workdir)
        return
    logger.info("Installing skill file by file from the GitHub API", repo=f"{owner}/{repo}", skill=skill_name)
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "cairnly-runtime"}
    async with make_http_client(timeout=20.0, headers=headers) as client:
        if hinted_path:
            src_path = hinted_path
            entries = await _list_dir(client, owner, repo, src_path)
            if not entries:
                raise HTTPException(
                    status_code=404,
                    detail=f"Skill path '{src_path}' not found in {owner}/{repo}",
                )
        else:
            src_path, entries = await _resolve_skill_path(client, owner, repo, skill_name)
        if src_path == ".":
            if not any(e.get("name") == "SKILL.md" for e in entries):
                raise HTTPException(status_code=404, detail=f"No root SKILL.md in {owner}/{repo}")
        await _download_tree(client, owner, repo, src_path, entries, workdir)


async def _refresh_live_workspace_after_install(
    body: InstallSkillRequest,
    registry: Any,
    store: Any,
) -> None:
    try:
        try:
            rows = await store.list()
        except Exception:
            rows = []

        if body.target == "global":
            workspace_ids = [row.id for row in rows]
            workspace_root: Path | None = None
        else:
            workspace_root = _require_workspace(body.workspace_root)
            workspace_ids: list[str] = []
            if body.workspace_id:
                workspace_ids.append(body.workspace_id)
        for row in rows:
            if workspace_root is None:
                continue
            try:
                row_root = Path(row.workspace_root).expanduser().resolve()
            except (OSError, ValueError):
                continue
            if row_root == workspace_root and row.id not in workspace_ids:
                workspace_ids.append(row.id)

        for workspace_id in workspace_ids:
            workspace = await registry.get(workspace_id)
            if workspace is None:
                continue
            if workspace_root is not None:
                try:
                    live_root = Path(workspace.workspace_root).expanduser().resolve()
                except (OSError, ValueError):
                    continue
                if live_root != workspace_root:
                    continue
            # A skill install changes only the skills category — no need to
            # touch live MCP sessions.
            await workspace.refresh(frozenset({ConfigChangeKind.skills}))
    except Exception:
        logger.warning("Failed to refresh workspace after skill install", exc_info=True)


async def _record_skill_download(
    gateway: GatewayProxyDep,
    *,
    source: str,
    item_id: str,
) -> None:
    try:
        await gateway.request_json(
            method="POST",
            path="/v1/store/downloads",
            json_body={
                "resource_type": "skill",
                "resource_id": item_id,
                "source": source,
            },
        )
    except Exception:
        logger.warning(
            "Failed to record skill download",
            source=source,
            item_id=item_id,
            exc_info=True,
        )


def _community_install(item_id: str) -> dict[str, Any]:
    """A skills.sh skill (``owner/repo/skill``) installs straight from GitHub.

    Parsing it here rejects anything that isn't a GitHub skill path before a
    download starts.
    """
    _parse_community_repo_id(item_id)
    return {"source": "community", "item_id": item_id, "install_type": "community_github"}


async def _resolve_marketplace_install(
    gateway: GatewayProxyDep,
    body: InstallSkillRequest,
) -> dict[str, Any]:
    if body.source == "community" and body.item_id:
        return _community_install(body.item_id)
    try:
        payload = await gateway.request_json(
            method="POST",
            path="/v1/store/skills/resolve-install",
            json_body={"source": body.source, "item_id": body.item_id},
        )
    except httpx2.HTTPStatusError as exc:
        # Surface Marketplace's own codes ("isn't available", "Update Cairnly")
        # instead of "Upstream request failed".
        if exc.response.status_code in (404, 426):
            raise marketplace_install_error(exc.response, body.display_name) from exc
        raise
    if not isinstance(payload, dict):
        raise HTTPException(status_code=502, detail="Marketplace returned an invalid skill install descriptor")
    source = payload.get("source")
    item_id = payload.get("item_id")
    install_type = payload.get("install_type")
    if source not in {"yaml", "aif", "community"}:
        raise HTTPException(status_code=502, detail="Marketplace returned an invalid skill source")
    if not isinstance(item_id, str) or not item_id.strip():
        raise HTTPException(status_code=502, detail="Marketplace returned an invalid skill item id")
    if install_type not in {"vercel_github", "community_github", "gitlab_archive"}:
        raise HTTPException(status_code=502, detail="Marketplace returned an invalid skill install type")
    return payload


def _safe_relative_file_path(raw_path: str) -> PurePosixPath:
    path = PurePosixPath(raw_path)
    if path.is_absolute() or not path.parts or any(part in {"", ".", ".."} for part in path.parts):
        raise HTTPException(status_code=422, detail=f"Refusing unsafe skill file path: {raw_path}")
    return path


def _ensure_target_inside(dest: Path, relative_path: PurePosixPath) -> Path:
    target = (dest / Path(*relative_path.parts)).resolve()
    try:
        target.relative_to(dest.resolve())
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Refusing path outside skill directory: {relative_path}",
        ) from exc
    return target


def _extract_aif_archive_bytes(archive: bytes, dest: Path) -> list[str]:
    files: list[tuple[PurePosixPath, bytes]] = []
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
        for member in tar.getmembers():
            if not member.isfile():
                continue
            raw = PurePosixPath(member.name)
            if raw.is_absolute() or any(part in {"", ".", ".."} for part in raw.parts):
                raise HTTPException(status_code=422, detail=f"Refusing unsafe archive member: {member.name}")
            if len(raw.parts) < 2:
                continue
            rel = _safe_relative_file_path("/".join(raw.parts[1:]))
            extracted = tar.extractfile(member)
            if extracted is None:
                continue
            files.append((rel, extracted.read()))

    written: list[str] = []
    for rel, content in files:
        target = _ensure_target_inside(dest, rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        written.append(str(target))
    return written


def _refuse_reviewed_folder(skills_root: Path, skill_name: str) -> None:
    try:
        owned = _load_lock(skills_root).get(skill_name) is not None and (skills_root / skill_name).exists()
    except LockFileUnreadable as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "lock_file_unreadable", "message": "Couldn't read skills.lock.json; fix or delete it, then try again."},
        ) from exc
    if owned:
        # A reviewed install owns this folder; mixing unreviewed files into it
        # would still report the approved revision.
        raise HTTPException(
            status_code=409,
            detail={
                "code": "skill_name_taken",
                "message": f"{skill_name} is installed from the Marketplace's reviewed skills. Update it from the Store.",
            },
        )


def _drop_stale_lock_entry(skills_root: Path, skill_name: str) -> None:
    """A lock entry whose folder was deleted by hand mustn't claim the legacy
    copy about to take its place as that reviewed skill's revision."""
    skills = _load_lock(skills_root)
    if skill_name in skills and not (skills_root / skill_name).exists():
        skills.pop(skill_name)
        _write_lock(skills_root, skills)


async def _fetch_legacy_skill(descriptor: dict[str, Any], settings: Any, workdir: Path) -> None:
    """Download a non-reviewed skill into ``workdir``, a private temp folder
    (never the skills folder or its staging, which installs clear)."""
    item_id = descriptor["item_id"]
    install_type = descriptor["install_type"]
    if install_type == "vercel_github":
        owner, repo, repo_skill_name = _parse_repo_id(item_id)
        await _fetch_github_skill(owner, repo, repo_skill_name, None, workdir)
    elif install_type == "gitlab_archive":
        try:
            location = descriptor.get("location")
            if not isinstance(location, dict):
                raise HTTPException(status_code=502, detail="Marketplace returned invalid AIF archive metadata")
            archive = await AifArchiveClient(settings).download_archive(
                base_url=str(location.get("base_url") or ""),
                project_id=str(location.get("project_id") or ""),
                ref=str(location.get("ref") or ""),
                path=str(location.get("path") or ""),
            )
            await asyncio.to_thread(_extract_aif_archive_bytes, archive, workdir)
        except AifArchiveError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    elif install_type == "community_github":
        owner, repo, repo_skill_name, hinted_path = _parse_community_repo_id(item_id)
        await _fetch_github_skill(owner, repo, repo_skill_name, hinted_path, workdir)


@router.get("/installed-revisions", operation_id="list_installed_skill_revisions")
async def list_installed_skill_revisions(workspace_root: str | None = None) -> dict[str, Any]:
    """Which Marketplace skill and revision own each installed folder.

    Folders installed before reviewed skills, or by hand, aren't listed, so
    they never show Update available.
    """
    return installed_revisions(Path(workspace_root).expanduser() if workspace_root else None)


@router.post("/install", response_model=InstallSkillResponse, operation_id="install_skill")
async def install_skill(
    body: InstallSkillRequest,
    gateway: GatewayProxyDep,
    settings: SettingsDep,
    registry: WorkspaceRegistryDep,
    store: WorkspaceStoreDep,
) -> InstallSkillResponse:
    """Install a catalog skill into the workspace or global location."""
    if body.skill_id:
        installed, installed_files, descriptor = await install_reviewed_skill(
            gateway,
            skill_id=body.skill_id,
            display_name=body.display_name,
            skills_root=_skills_base(body.target, body.workspace_root),
            gitlab_token=settings.gitlab_pat,
            replace_unowned=body.replace_unowned,
        )
        logger.info(
            "Reviewed skill installed",
            skill_id=descriptor["skill_id"],
            revision_id=descriptor["revision_id"],
            target=body.target,
            installed_path=str(installed),
            file_count=len(installed_files),
        )
        await _refresh_live_workspace_after_install(body, registry, store)
        await _record_skill_download(gateway, source="marketplace", item_id=descriptor["skill_id"])
        return InstallSkillResponse(ok=True, installed_path=str(installed), files=installed_files)

    if body.source is None or not body.item_id:
        raise HTTPException(status_code=422, detail="skill_id, or source and item_id, is required")
    skill_name = _validate_skill_name(body.display_name)
    dest = _resolve_dest(body.target, body.workspace_root, skill_name)
    skills_root = dest.parent
    # Checked before resolving to save the work, and again under the lock.
    _refuse_reviewed_folder(skills_root, skill_name)
    source, item_id = body.source, body.item_id
    try:
        descriptor = await _resolve_marketplace_install(gateway, body)
        source, item_id = descriptor["source"], descriptor["item_id"]
        with tempfile.TemporaryDirectory(prefix="cairnly-skill-") as tmp:
            # Downloads run outside the lock (like reviewed installs), so a
            # slow GitHub fetch never holds up installs into this root.
            workdir = Path(tmp) / skill_name
            workdir.mkdir()
            await _fetch_legacy_skill(descriptor, settings, workdir)
            relative = sorted(path.relative_to(workdir) for path in workdir.rglob("*") if path.is_file())
            if not relative:
                raise HTTPException(
                    status_code=502,
                    detail=f"Skill '{item_id}' resolved but contained no files",
                )
            async with root_lock(skills_root):
                await asyncio.to_thread(recover_skill_installs, skills_root)
                # A reviewed install may have claimed the name meanwhile.
                _refuse_reviewed_folder(skills_root, skill_name)
                await asyncio.to_thread(_drop_stale_lock_entry, skills_root, skill_name)
                staged = await asyncio.to_thread(new_staged_folder, skills_root, skill_name)
                try:
                    await asyncio.to_thread(shutil.copytree, workdir, staged, dirs_exist_ok=True)
                    # The whole folder is replaced, so stale files go, and so do
                    # files a user added to a legacy skill folder by hand.
                    await asyncio.to_thread(swap_staged_into_place, staged, skills_root, skill_name)
                finally:
                    await asyncio.to_thread(remove_tree_quietly, staged)
    except HTTPException as exc:
        logger.warning(
            "Skill install failed",
            source=source,
            item_id=item_id,
            status_code=exc.status_code,
            detail=exc.detail,
        )
        raise
    except Exception:
        logger.warning("Skill install failed", source=source, item_id=item_id, exc_info=True)
        raise
    files = [str(dest / path) for path in relative]

    logger.info(
        "Skill installed",
        source=source,
        item_id=item_id,
        target=body.target,
        installed_path=str(dest),
        file_count=len(files),
    )
    await _refresh_live_workspace_after_install(body, registry, store)
    if source != "community":
        # skills.sh counts its own installs; only Marketplace skills are counted here.
        await _record_skill_download(gateway, source=source, item_id=item_id)
    return InstallSkillResponse(ok=True, installed_path=str(dest), files=files)
