"""Chat transfer for hand-off.

The source packs one Chat into a gzip tarball:

``manifest.json``
    Format, source host and workspace, the Chat row (title, pin, timestamps,
    metadata, extra) and its segment index rows.
``chat/...``
    The Chat folder: ``meta.json``, indexed ``segment-NNN.jsonl`` files,
    ``plans/``, ``submission-ledger.jsonl`` and ``scratchpad/``.
``memory/<entry>.md``
    The workspace memory, which travels with its project.

The target prepares the folder under a hidden name, re-keys it to its own
workspace, owner and (only when the ID is taken) a fresh Chat ID, then moves
it into place and publishes the Chat row with its segment rows in one SQLite
transaction — the same visibility boundary as a fork.
"""

from __future__ import annotations

import hashlib
import json
import platform
import re
import shutil
import socket
import tarfile
import tempfile
import uuid
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import Any

import anyio
import anyio.to_thread
import structlog
from sqlalchemy import select
from cairnly_sdk.chat import Chat

from local_runtime.context import normalize_client_context
from local_runtime.handoff.archive import (
    HandoffError,
    Skipped,
    add_json,
    add_path,
    exclusive,
    files_only_filter,
    open_archive,
    read_json,
    rebased_members,
    remove_quietly,
)
from local_runtime.persistence.chat.chat_metadata import rekey_meta_file
from local_runtime.persistence.chat.ui_index import is_ui_index
from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.persistence.files.file_layout import (
    chat_dir,
    chat_pending_path,
    workspace_dir,
    workspace_memory_dir,
)
from local_runtime.persistence.sql.models import ChatModel
from local_runtime.scratchpad.schema import ChatScratchpadManifest
from local_runtime.version import get_runtime_version

logger = structlog.get_logger(__name__)

CHAT_FORMAT = "cairnly.chat-handoff/v1"
CHAT_MANIFEST = "manifest.json"
CHAT_PREFIX = "chat/"
MEMORY_PREFIX = "memory/"

_CHAT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SEGMENT_RE = re.compile(r"^segment-[0-9]{3,}\.jsonl$")
_MEMORY_FILE_RE = re.compile(r"^(?:MEMORY|[a-z0-9][a-z0-9_]{0,95})\.md$")
_MEMORY_INDEX = "MEMORY.md"
# Never carried: a suspended approval belongs to the source's live agent.
_EXCLUDED_CHAT_FILES = {"pending_interaction.json"}


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _iso(value: Any) -> str | None:
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, str) and value:
        try:
            return datetime.fromisoformat(value).isoformat()
        except ValueError:
            return None
    return None


# ---------------------------------------------------------------------------
# Source: export
# ---------------------------------------------------------------------------


async def _require_chat(manager: Any, workspace_id: str, chat_id: str) -> Chat:
    try:
        chat = await manager.store.get_chat_by_id(chat_id)
    except KeyError as exc:
        raise HandoffError("handoff_chat_not_found", "Chat not found", status_code=404) from exc
    owner_workspace = await manager.chat_repository.get_chat_workspace_id(chat_id)
    if owner_workspace != workspace_id:
        raise HandoffError(
            "handoff_chat_not_found", "Chat does not belong to this workspace", status_code=404
        )
    return chat


def _require_idle(manager: Any, data_root: Path, workspace_id: str, chat_id: str) -> None:
    agent = manager.chat_agents.get(chat_id)
    task = getattr(agent, "current_turn_task", None) if agent is not None else None
    if task is not None and not task.done():
        raise HandoffError(
            "handoff_chat_busy",
            "Wait for the current reply to finish, or stop it, before handing off",
            status_code=409,
        )
    if chat_pending_path(data_root, workspace_id, chat_id).exists():
        raise HandoffError(
            "handoff_chat_awaiting_input",
            "Answer the pending approval or question before handing off",
            status_code=409,
        )
    folder = chat_dir(data_root, workspace_id, chat_id)
    if any(folder.glob(".segment-*.pending")):
        raise HandoffError(
            "handoff_chat_busy",
            "The conversation is being compacted; try again in a moment",
            status_code=409,
        )


def _stat(path: Path) -> list[int] | None:
    try:
        info = path.stat()
    except OSError:
        return None
    return [info.st_size, info.st_mtime_ns]


async def chat_revision(manager: Any, workspace_id: str, chat_id: str) -> str:
    """A fingerprint of what any new activity in the Chat changes.

    Turns append to the active segment and update ``meta.json``; compaction
    adds a segment; a question or approval writes the pending sidecar.
    """

    data_root: Path = manager.settings.resolved_data_dir
    folder = chat_dir(data_root, workspace_id, chat_id)
    segments = await manager.message_store.list_segments(chat_id=chat_id)
    parts: list[Any] = [
        [int(segment.seq), str(segment.path), int(segment.is_active), _stat(folder / str(segment.path))]
        for segment in segments
    ]
    parts.append(["meta.json", _stat(folder / "meta.json")])
    parts.append(["pending", chat_pending_path(data_root, workspace_id, chat_id).exists()])
    return hashlib.sha256(json.dumps(parts).encode("utf-8")).hexdigest()[:32]


def _chat_files(folder: Path, indexed_segments: set[str]) -> list[Path]:
    files: list[Path] = []
    for path in sorted(folder.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        relative = path.relative_to(folder)
        name = relative.as_posix()
        if name in _EXCLUDED_CHAT_FILES or path.name.endswith(".pending") or is_ui_index(path):
            # A UI index is a cache of its segment; the importing side builds its own.
            continue
        if len(relative.parts) == 1 and _SEGMENT_RE.match(name) and name not in indexed_segments:
            # A segment file without an index row was never published.
            continue
        files.append(path)
    return files


async def export_chat(manager: Any, *, workspace_id: str, chat_id: str, output: Path) -> dict[str, Any]:
    """Write the Chat's hand-off tarball to ``output``; return its manifest."""

    data_root: Path = manager.settings.resolved_data_dir
    chat = await _require_chat(manager, workspace_id, chat_id)
    if chat.status != "active":
        raise HandoffError(
            "handoff_chat_archived", "Restore the Chat before handing it off", status_code=409
        )
    _require_idle(manager, data_root, workspace_id, chat_id)
    workspace = await manager.workspace_store.get_required(workspace_id)
    segments = await manager.message_store.list_segments(chat_id=chat_id)
    if not segments:
        raise HandoffError(
            "handoff_chat_empty", "The Chat has no conversation to hand off", status_code=409
        )

    manifest: dict[str, Any] = {
        "format": CHAT_FORMAT,
        "exported_at": _now(),
        # Completion compares against this so later activity is never archived.
        "revision": await chat_revision(manager, workspace_id, chat_id),
        "source": {
            "hostname": socket.gethostname(),
            "platform": platform.system().lower(),
            "runtime_version": get_runtime_version(),
            "workspace_id": workspace_id,
            "workspace_root": workspace.workspace_root,
        },
        "chat": {
            "chat_id": chat.chat_id,
            "title": chat.title,
            "is_pinned": chat.is_pinned,
            "created_at": _iso(chat.created_at),
            "updated_at": _iso(chat.updated_at),
            "metadata": chat.metadata,
            "extra": chat.extra,
        },
        "segments": [
            {
                "seq": int(segment.seq),
                "path": str(segment.path),
                "first_line_kind": str(segment.first_line_kind),
                "context_info": dict(segment.context_info or {}),
                "is_active": int(segment.is_active),
                "created_at": str(segment.created_at),
            }
            for segment in segments
        ],
    }
    warnings = await anyio.to_thread.run_sync(
        _write_chat_archive,
        output,
        manifest,
        chat_dir(data_root, workspace_id, chat_id),
        workspace_memory_dir(data_root, workspace_id),
    )
    if warnings:
        logger.warning("handoff.chat_export_skipped", chat_id=chat_id, warnings=warnings)
    return manifest


def _write_chat_archive(output: Path, manifest: dict[str, Any], folder: Path, memory: Path) -> list[str]:
    warnings: list[str] = []
    indexed = {str(segment["path"]) for segment in manifest["segments"]}
    with tarfile.open(output, "w:gz", compresslevel=6) as tar:
        add_json(tar, CHAT_MANIFEST, manifest)
        for path in _chat_files(folder, indexed):
            add_path(tar, path, f"{CHAT_PREFIX}{path.relative_to(folder).as_posix()}", warnings)
        if memory.is_dir() and not memory.is_symlink():
            for path in sorted(memory.iterdir()):
                if _MEMORY_FILE_RE.match(path.name) and path.is_file() and not path.is_symlink():
                    add_path(tar, path, f"{MEMORY_PREFIX}{path.name}", warnings)
    return warnings


# ---------------------------------------------------------------------------
# Target: import
# ---------------------------------------------------------------------------


def _read_manifest(tar: tarfile.TarFile) -> dict[str, Any]:
    manifest = read_json(tar, CHAT_MANIFEST)
    if manifest.get("format") != CHAT_FORMAT:
        raise HandoffError(
            "handoff_archive_unsupported",
            "This Runtime does not understand the hand-off archive; update Cairnly on both machines",
        )
    chat = manifest.get("chat")
    source = manifest.get("source")
    segments = manifest.get("segments")
    if not isinstance(chat, dict) or not isinstance(source, dict) or not isinstance(segments, list):
        raise HandoffError("handoff_archive_invalid", "The hand-off archive is incomplete")
    chat_id = chat.get("chat_id")
    if not isinstance(chat_id, str) or not _CHAT_ID_RE.match(chat_id):
        raise HandoffError("handoff_archive_invalid", "The hand-off archive has an invalid Chat ID")
    if not segments:
        raise HandoffError("handoff_archive_invalid", "The hand-off archive has no conversation")
    for expected, segment in enumerate(segments):
        if (
            not isinstance(segment, dict)
            or segment.get("seq") != expected
            or segment.get("path") != f"segment-{expected:03d}.jsonl"
        ):
            raise HandoffError(
                "handoff_archive_invalid", "The hand-off archive has an invalid segment index"
            )
    return manifest


async def _chat_id_taken(manager: Any, data_root: Path, workspace_id: str, chat_id: str) -> bool:
    async with manager.session_factory() as session:
        result = await session.execute(select(ChatModel.id).where(ChatModel.id == chat_id))
        if result.scalar_one_or_none() is not None:
            return True
    return chat_dir(data_root, workspace_id, chat_id).exists()


def _write_json(path: Path, value: dict[str, Any]) -> None:
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    atomic_replace(temporary, path)


def _rebase_path(value: str, old_root: str | None, new_root: str) -> str:
    if not old_root:
        return value
    old = Path(old_root)
    try:
        relative = Path(value).relative_to(old)
    except ValueError:
        return value
    return str(Path(new_root) / relative)


def _rekey_meta(folder: Path, *, workspace_id: str, chat_id: str) -> None:
    try:
        rekey_meta_file(folder, workspace_id=workspace_id, chat_id=chat_id)
    except ValueError as exc:
        raise HandoffError("handoff_archive_invalid", "The Chat's meta.json is invalid") from exc


def _rekey_scratchpad(
    folder: Path,
    *,
    workspace_id: str,
    chat_id: str,
    source_chat_id: str,
    owner_id: str,
    old_root: str | None,
    new_root: str,
) -> None:
    path = folder / "scratchpad" / "manifest.json"
    if not path.is_file():
        return
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise HandoffError("handoff_archive_invalid", "The Chat's Scratchpad manifest is invalid") from exc
    if not isinstance(raw, dict):
        raise HandoffError("handoff_archive_invalid", "The Chat's Scratchpad manifest is invalid")
    raw["workspace_id"] = workspace_id
    raw["chat_id"] = chat_id
    raw["owner_id"] = owner_id
    references = raw.get("references")
    for reference in references.values() if isinstance(references, dict) else ():
        if not isinstance(reference, dict):
            continue
        target = reference.get("target")
        if isinstance(target, dict) and target.get("kind") == "local_path":
            canonical = target.get("canonical_path")
            if isinstance(canonical, str):
                target["canonical_path"] = _rebase_path(canonical, old_root, new_root)
        annotation = reference.get("annotation")
        annotation_target = annotation.get("target") if isinstance(annotation, dict) else None
        if isinstance(annotation_target, dict) and annotation_target.get("chat_id") == source_chat_id:
            annotation_target["chat_id"] = chat_id
    try:
        manifest = ChatScratchpadManifest.model_validate(raw)
    except ValueError as exc:
        raise HandoffError("handoff_archive_invalid", "The Chat's Scratchpad manifest is invalid") from exc
    _write_json(path, manifest.model_dump(mode="json"))


def _merge_memory(tar: tarfile.TarFile, destination: Path, warnings: list[str]) -> int:
    """Add incoming memory entries this workspace does not have yet."""

    members = [
        member
        for member in rebased_members(tar.getmembers(), MEMORY_PREFIX)
        if member.isfile() and _MEMORY_FILE_RE.match(member.name)
    ]
    if not members:
        return 0
    if destination.is_symlink() or (destination.exists() and not destination.is_dir()):
        warnings.append("Workspace memory was not merged: its folder is not a directory here")
        return 0
    destination.mkdir(parents=True, exist_ok=True)
    added = 0
    for member in members:
        target = destination / member.name
        if target.exists() or target.is_symlink():
            continue
        source = tar.extractfile(f"{MEMORY_PREFIX}{member.name}")
        if source is None:
            continue
        temporary = destination / f".{member.name}.{uuid.uuid4().hex}.tmp"
        temporary.write_bytes(source.read())
        atomic_replace(temporary, target)
        added += 1
    return added


def _load_manifest(archive: Path) -> dict[str, Any]:
    with open_archive(archive) as tar:
        return _read_manifest(tar)


def _prepare_chat_folder(
    archive: Path,
    manifest: dict[str, Any],
    *,
    chats_root: Path,
    final: Path,
    workspace_id: str,
    chat_id: str,
    owner_id: str,
    new_root: str,
    warnings: list[str],
) -> None:
    """Unpack, re-key and move the Chat folder into place (still unpublished)."""

    source = manifest["source"]
    old_root = source.get("workspace_root") if isinstance(source.get("workspace_root"), str) else None
    staging = Path(tempfile.mkdtemp(prefix=".handoff-", dir=chats_root))
    try:
        with open_archive(archive) as tar:
            skipped: Skipped = []
            members = rebased_members(tar.getmembers(), CHAT_PREFIX)
            tar.extractall(staging, members=members, filter=files_only_filter(skipped))
            warnings.extend(f"Skipped {name}: {reason}" for name, reason in skipped)
        for row in manifest["segments"]:
            if not (staging / row["path"]).is_file():
                raise HandoffError(
                    "handoff_archive_invalid", f"The hand-off archive is missing {row['path']}"
                )
        _rekey_meta(staging, workspace_id=workspace_id, chat_id=chat_id)
        _rekey_scratchpad(
            staging,
            workspace_id=workspace_id,
            chat_id=chat_id,
            source_chat_id=manifest["chat"]["chat_id"],
            owner_id=owner_id,
            old_root=old_root,
            new_root=new_root,
        )
        atomic_replace(staging, final)
    finally:
        remove_quietly(staging)


def _merge_memory_from(archive: Path, destination: Path, warnings: list[str]) -> None:
    try:
        with open_archive(archive) as tar:
            _merge_memory(tar, destination, warnings)
    except OSError as exc:
        warnings.append(f"Workspace memory was not merged: {exc.strerror or exc}")


async def import_chat(
    manager: Any,
    *,
    workspace_id: str,
    archive: Path,
    source_space: str | None = None,
) -> tuple[Chat, list[str]]:
    """Publish the Chat in ``archive`` into this Runtime's ``workspace_id``."""

    data_root: Path = manager.settings.resolved_data_dir
    try:
        workspace = await manager.workspace_store.get_required(workspace_id)
    except KeyError as exc:
        raise HandoffError("handoff_workspace_not_found", "Workspace not found", status_code=404) from exc
    user_id, _ = await manager.auth.effective_identity()
    warnings: list[str] = []

    manifest = await anyio.to_thread.run_sync(_load_manifest, archive)
    source_chat_id: str = manifest["chat"]["chat_id"]
    # One arrival per source Chat at a time: two would pick the same free ID.
    with exclusive(
        f"chat:{data_root.resolve()}:{source_chat_id}",
        code="handoff_chat_import_busy",
        message="This Chat is already arriving here; wait for it to finish",
    ):
        chat = await _publish_chat(
            manager,
            manifest,
            archive=archive,
            workspace=workspace,
            workspace_id=workspace_id,
            user_id=user_id,
            source_space=source_space,
            warnings=warnings,
        )

    await anyio.to_thread.run_sync(
        _merge_memory_from, archive, workspace_memory_dir(data_root, workspace_id), warnings
    )
    logger.info(
        "handoff.chat_imported",
        chat_id=chat.chat_id,
        source_chat_id=source_chat_id,
        workspace_id=workspace_id,
        warnings=len(warnings),
    )
    return chat, warnings


async def _publish_chat(
    manager: Any,
    manifest: dict[str, Any],
    *,
    archive: Path,
    workspace: Any,
    workspace_id: str,
    user_id: str,
    source_space: str | None,
    warnings: list[str],
) -> Chat:
    data_root: Path = manager.settings.resolved_data_dir
    source = manifest["source"]
    source_chat = manifest["chat"]
    source_chat_id: str = source_chat["chat_id"]
    chat_id = source_chat_id
    if await _chat_id_taken(manager, data_root, workspace_id, chat_id):
        chat_id = f"chat_{uuid.uuid4().hex[:12]}"

    chats_root = workspace_dir(data_root, workspace_id) / "chats"
    chats_root.mkdir(parents=True, exist_ok=True)
    final = chat_dir(data_root, workspace_id, chat_id)
    moved = published = False
    try:
        await anyio.to_thread.run_sync(
            partial(
                _prepare_chat_folder,
                archive,
                manifest,
                chats_root=chats_root,
                final=final,
                workspace_id=workspace_id,
                chat_id=chat_id,
                owner_id=user_id,
                new_root=workspace.workspace_root,
                warnings=warnings,
            )
        )
        moved = True
        metadata = dict(source_chat.get("metadata") or {})
        metadata.pop("handed_off_to", None)
        if chat_id != source_chat_id:
            metadata.pop("external_chat_id", None)
        metadata["handoff"] = {
            "from_space": source_space,
            "from_host": source.get("hostname"),
            "from_platform": source.get("platform"),
            "from_workspace_root": source.get("workspace_root"),
            "from_chat_id": source_chat_id,
            "at": _now(),
        }
        extra = dict(source_chat.get("extra") or {})
        # The client stays the same; the platform and shell are this host's.
        source_context = extra.get("client_context")
        client_context = {
            key: value
            for key, value in (source_context if isinstance(source_context, dict) else {}).items()
            if key not in {"platform", "shell"}
        }
        client_context.update(workspace.client_context or {})
        extra["client_context"] = normalize_client_context(
            client_context, default_host_client="other"
        ).model_dump(mode="python")
        try:
            chat = await manager.store.create_chat_with_segments(
                user_id=user_id,
                chat_id=chat_id,
                segment_rows=manifest["segments"],
                title=source_chat.get("title"),
                metadata=metadata,
                extra=extra,
                workspace_id=workspace_id,
                is_pinned=bool(source_chat.get("is_pinned")),
                created_at=_iso(source_chat.get("created_at")),
            )
        except ValueError as exc:
            raise HandoffError("handoff_archive_invalid", str(exc)) from exc
        published = True
        return chat
    finally:
        # Only a folder this import moved into place is ours to remove.
        if moved and not published:
            await anyio.to_thread.run_sync(partial(shutil.rmtree, final, ignore_errors=True))


# ---------------------------------------------------------------------------
# Source: complete
# ---------------------------------------------------------------------------


async def complete_handoff(
    manager: Any,
    *,
    workspace_id: str,
    chat_id: str,
    target_space: str | None,
    target_host: str | None,
    target_workspace_root: str,
    target_chat_id: str,
    archive: bool,
    expected_revision: str | None = None,
) -> bool:
    """Record where the Chat went and, by default, move it to the recycle bin.

    ``expected_revision`` is the revision the hand-off exported. A Chat that
    is busy or changed since then is left untouched: its newer activity is
    not in the copy and must not disappear into the recycle bin.
    """

    chat = await _require_chat(manager, workspace_id, chat_id)
    if chat.status == "active":
        _require_idle(manager, manager.settings.resolved_data_dir, workspace_id, chat_id)
        if expected_revision is not None and expected_revision != await chat_revision(
            manager, workspace_id, chat_id
        ):
            raise HandoffError(
                "handoff_chat_changed",
                "It changed after it was copied, so it was left in place",
                status_code=409,
            )
    await manager.store.update_chat(
        chat_id,
        chat.user_id,
        metadata_updates={
            "handed_off_to": {
                "space": target_space,
                "host": target_host,
                "workspace_root": target_workspace_root,
                "chat_id": target_chat_id,
                "at": _now(),
            }
        },
    )
    if not archive or chat.status != "active":
        return False
    await manager.chat_repository.archive_chat(chat_id)
    await manager.close_chat(chat_id)
    return True


# ---------------------------------------------------------------------------
# Model context
# ---------------------------------------------------------------------------


def handoff_prompt_section(metadata: dict[str, Any], workspace_root: str) -> str | None:
    """Tell the model where an imported Chat used to run.

    Earlier turns keep the source machine's absolute paths in their tool
    calls; without this note the model tends to reuse them verbatim.
    """

    handoff = metadata.get("handoff")
    if not isinstance(handoff, dict):
        return None
    origin = handoff.get("from_space") or handoff.get("from_host") or "another machine"
    old_root = handoff.get("from_workspace_root")
    lines = [f"This chat was handed off from {origin} and now continues on this machine."]
    if isinstance(old_root, str) and old_root and old_root != workspace_root:
        lines.append(
            f"Earlier messages ran with the project at `{old_root}`; it now lives at "
            f"`{workspace_root}`. Treat paths under the old location in earlier messages "
            "as the same files under the new one."
        )
    lines.append(
        "Installed tools, credentials, environment variables and running processes may "
        "differ from the previous machine; check before relying on them."
    )
    return "\n".join(lines)
