"""User-scoped runtime data migration, independent from authentication."""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import stat
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import aiosqlite

from local_runtime.customization import (
    CUSTOMIZATION_FILE_NAME,
    CustomizationStore,
    CustomizationStoreError,
)
from local_runtime.persistence.files.atomic import atomic_replace, sync_directory
from local_runtime.persistence.files.segment_publication import pending_segment_path
from local_runtime.persistence.sql.workspace_store import identity_key
from local_runtime.scratchpad.schema import (
    ChatScratchpadManifest,
    DraftScratchpadManifest,
)

_STORAGE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_DRAFT_ID_RE = re.compile(r"^draft_[A-Za-z0-9_-]{8,96}$")
_SEGMENT_FILE_RE = re.compile(r"^segment-[0-9]+\.jsonl$")
_MEMORY_FILE_RE = re.compile(r"^(?:MEMORY|[a-z0-9][a-z0-9_]{0,95})\.md$")
_COPY_CHUNK_BYTES = 1024 * 1024



@dataclass(frozen=True)
class _TreeMigration:
    source: Path
    target: Path


def _lstat(path: Path) -> os.stat_result | None:
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


def _is_link_or_junction(path: Path, info: os.stat_result | None = None) -> bool:
    info = info or _lstat(path)
    if info is None or stat.S_ISLNK(info.st_mode):
        return info is not None
    return bool(getattr(path, "is_junction", lambda: False)())


def _require_real_directory(path: Path) -> bool:
    info = _lstat(path)
    if info is None:
        return False
    if _is_link_or_junction(path, info) or not stat.S_ISDIR(info.st_mode):
        raise RuntimeError(f"Unsafe runtime migration directory: {path}")
    return True


def _require_descendant_directory(data_root: Path, directory: Path) -> bool:
    try:
        relative = directory.relative_to(data_root)
    except ValueError as exc:
        raise RuntimeError("Runtime migration source escaped its data root") from exc
    current = data_root
    for part in relative.parts:
        current = current / part
        if not _require_real_directory(current):
            return False
    return True


def _read_regular_file(path: Path) -> bytes:
    before = _lstat(path)
    if before is None or _is_link_or_junction(path, before) or not stat.S_ISREG(before.st_mode):
        raise RuntimeError(f"Unsafe runtime migration file: {path}")
    with path.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(opened.st_mode)
            or opened.st_dev != before.st_dev
            or opened.st_ino != before.st_ino
        ):
            raise RuntimeError(f"Runtime migration file changed while opening: {path}")
        content = stream.read()
    after = _lstat(path)
    if (
        after is None
        or _is_link_or_junction(path, after)
        or after.st_dev != before.st_dev
        or after.st_ino != before.st_ino
        or after.st_size != before.st_size
        or after.st_mtime_ns != before.st_mtime_ns
    ):
        raise RuntimeError(f"Runtime migration file changed while reading: {path}")
    return content


def _load_manifest[ManifestT: (ChatScratchpadManifest, DraftScratchpadManifest)](path: Path, model_type: type[ManifestT]) -> ManifestT:
    try:
        return model_type.model_validate_json(_read_regular_file(path))
    except RuntimeError:
        raise
    except (TypeError, ValueError) as exc:
        raise RuntimeError(f"Invalid Scratchpad manifest: {path}") from exc


def _validate_regular_tree(root: Path) -> None:
    if not _require_real_directory(root):
        raise RuntimeError(f"Runtime migration directory disappeared: {root}")
    with os.scandir(root) as entries:
        for entry in entries:
            path = Path(entry.path)
            if entry.is_symlink() or _is_link_or_junction(path):
                raise RuntimeError(f"Runtime migration refuses symlink or junction: {path}")
            if entry.is_dir(follow_symlinks=False):
                _validate_regular_tree(path)
            elif not entry.is_file(follow_symlinks=False):
                raise RuntimeError(f"Runtime migration refuses special file: {path}")


def _ensure_destination_directory(data_root: Path, destination: Path) -> None:
    try:
        relative = destination.relative_to(data_root)
    except ValueError as exc:
        raise RuntimeError("Runtime migration destination escaped its data root") from exc
    data_root.mkdir(parents=True, exist_ok=True)
    current = data_root
    for part in relative.parts:
        current = current / part
        info = _lstat(current)
        if info is None:
            current.mkdir()
        elif _is_link_or_junction(current, info) or not stat.S_ISDIR(info.st_mode):
            raise RuntimeError(f"Unsafe runtime migration destination: {current}")


def _copy_regular_file(source: Path, destination: Path) -> None:
    """Copy a stable regular file without overwriting divergent target data."""

    before = _lstat(source)
    if before is None or _is_link_or_junction(source, before) or not stat.S_ISREG(before.st_mode):
        raise RuntimeError(f"Unsafe runtime migration source file: {source}")
    target_info = _lstat(destination)
    if target_info is not None and (
        _is_link_or_junction(destination, target_info) or not stat.S_ISREG(target_info.st_mode)
    ):
        raise RuntimeError(f"Unsafe runtime migration destination file: {destination}")

    transaction: Path | None = None
    try:
        with (
            source.open("rb") as input_stream,
            tempfile.NamedTemporaryFile(
                mode="wb",
                dir=destination.parent,
                prefix=f".{destination.name}.",
                suffix=".migration",
                delete=False,
            ) as output_stream,
        ):
            transaction = Path(output_stream.name)
            opened = os.fstat(input_stream.fileno())
            if (
                not stat.S_ISREG(opened.st_mode)
                or opened.st_dev != before.st_dev
                or opened.st_ino != before.st_ino
            ):
                raise RuntimeError(f"Runtime migration source changed while opening: {source}")
            shutil.copyfileobj(input_stream, output_stream, _COPY_CHUNK_BYTES)
            output_stream.flush()
            os.fsync(output_stream.fileno())

        after = _lstat(source)
        if (
            after is None
            or _is_link_or_junction(source, after)
            or after.st_dev != before.st_dev
            or after.st_ino != before.st_ino
            or after.st_size != before.st_size
            or after.st_mtime_ns != before.st_mtime_ns
        ):
            raise RuntimeError(f"Runtime migration source changed while copying: {source}")
        if target_info is not None:
            # A previous interrupted transfer may already have prepared this
            # file. Identical content is retryable; divergent unindexed data
            # must remain recoverable rather than being silently replaced.
            if _regular_file_digest(transaction) != _regular_file_digest(destination):
                raise RuntimeError(f"Runtime migration file conflict: {destination}")
            return
        atomic_replace(transaction, destination)
        transaction = None
        sync_directory(destination.parent)
    finally:
        if transaction is not None:
            transaction.unlink(missing_ok=True)


def _regular_file_digest(path: Path) -> bytes:
    before = _lstat(path)
    if before is None or _is_link_or_junction(path, before) or not stat.S_ISREG(before.st_mode):
        raise RuntimeError(f"Unsafe runtime migration file: {path}")
    with path.open("rb") as stream:
        opened = os.fstat(stream.fileno())
        if (opened.st_dev, opened.st_ino) != (before.st_dev, before.st_ino):
            raise RuntimeError(f"Runtime migration file changed while opening: {path}")
        digest = hashlib.file_digest(stream, "sha256").digest()
    after = _lstat(path)
    if after is None or (
        after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns
    ) != (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns):
        raise RuntimeError(f"Runtime migration file changed while reading: {path}")
    return digest


def _copy_regular_tree(source: Path, destination: Path, *, target_data_root: Path) -> None:
    _validate_regular_tree(source)
    _ensure_destination_directory(target_data_root, destination)
    with os.scandir(source) as entries:
        for entry in entries:
            source_child = Path(entry.path)
            destination_child = destination / entry.name
            if entry.is_symlink() or _is_link_or_junction(source_child):
                raise RuntimeError(f"Runtime migration refuses symlink or junction: {source_child}")
            if entry.is_dir(follow_symlinks=False):
                _copy_regular_tree(
                    source_child,
                    destination_child,
                    target_data_root=target_data_root,
                )
            elif entry.is_file(follow_symlinks=False):
                _copy_regular_file(source_child, destination_child)
            else:
                raise RuntimeError(f"Runtime migration refuses special file: {source_child}")


def _copy_memory_files(
    source: Path,
    destination: Path,
    *,
    source_data_root: Path,
    target_data_root: Path,
) -> int:
    """Copy safe Markdown memory files without overwriting divergent entries."""

    if not _require_descendant_directory(source_data_root, source):
        return 0
    _ensure_destination_directory(target_data_root, destination)
    copied = 0
    with os.scandir(source) as entries:
        for entry in entries:
            source_file = Path(entry.path)
            if entry.name == ".memory.lock" or _MEMORY_FILE_RE.fullmatch(entry.name) is None:
                # Memory owns only the flat, registered Markdown layout. Ignore
                # unrelated files and directories without traversing them.
                continue
            if entry.is_symlink() or _is_link_or_junction(source_file):
                raise RuntimeError(f"Runtime migration refuses symlink or junction: {source_file}")
            if entry.is_dir(follow_symlinks=False):
                raise RuntimeError(f"Memory migration refuses nested directory: {source_file}")
            if not entry.is_file(follow_symlinks=False):
                raise RuntimeError(f"Memory migration refuses special file: {source_file}")

            destination_file = destination / entry.name
            if _lstat(destination_file) is not None:
                # Authenticated target memory is authoritative. An unowned
                # bootstrap file may fill a gap but must never overwrite or
                # block access to an existing user-scoped entry.
                _read_regular_file(destination_file)
                continue
            _copy_regular_file(source_file, destination_file)
            copied += 1
    return copied


def _copy_customization_file(source_data_root: Path, target_data_root: Path) -> int:
    """Best-effort copy bootstrap customization without blocking authentication."""

    source = source_data_root / CUSTOMIZATION_FILE_NAME
    if _lstat(source) is None:
        return 0
    destination = target_data_root / CUSTOMIZATION_FILE_NAME
    if _lstat(destination) is not None:
        return 0
    try:
        # Preferences are optional. Validate them before migration and leave
        # the source untouched if it is malformed or unsafe; login and Chat
        # construction must not depend on this convenience copy succeeding.
        CustomizationStore(source_data_root).read()
        _ensure_destination_directory(target_data_root, target_data_root)
        _copy_regular_file(source, destination)
    except (CustomizationStoreError, OSError, RuntimeError):
        return 0
    return 1


class RuntimeScopeMigrator:
    """Copy one user's persisted runtime state between isolated data roots."""

    def __init__(
        self,
        source_db: aiosqlite.Connection,
        *,
        source_data_dir: Path,
        target_data_dir: Path,
    ) -> None:
        self.source_db = source_db
        self.source_data_dir = source_data_dir
        self.target_data_dir = target_data_dir

    @staticmethod
    def _storage_id(value: Any, *, label: str) -> str:
        normalized = str(value or "")
        if _STORAGE_ID_RE.fullmatch(normalized) is None:
            raise RuntimeError(f"Invalid {label} ID during runtime migration")
        return normalized

    @staticmethod
    def _validate_draft_target(
        target: Path,
        *,
        workspace_id: str,
        draft_id: str,
        owner_id: str,
    ) -> None:
        if not _require_real_directory(target):
            return
        manifest = _load_manifest(target / "manifest.json", DraftScratchpadManifest)
        if (
            manifest.workspace_id != workspace_id
            or manifest.draft_id != draft_id
            or manifest.owner_id != owner_id
        ):
            raise RuntimeError("Existing Scratchpad draft target has different ownership")
        _validate_regular_tree(target)

    @staticmethod
    def _validate_chat_target(
        target: Path,
        *,
        workspace_id: str,
        chat_id: str,
        owner_id: str,
    ) -> None:
        if not _require_real_directory(target):
            return
        manifest = _load_manifest(target / "manifest.json", ChatScratchpadManifest)
        if (
            manifest.workspace_id != workspace_id
            or manifest.chat_id != chat_id
            or manifest.owner_id != owner_id
        ):
            raise RuntimeError("Existing Chat Scratchpad target has different ownership")
        _validate_regular_tree(target)

    def _draft_migrations(self, owner_id: str) -> list[tuple[str, _TreeMigration]]:
        workspaces_root = self.source_data_dir / "workspaces"
        if not _require_real_directory(workspaces_root):
            return []
        migrations: list[tuple[str, _TreeMigration]] = []
        with os.scandir(workspaces_root) as workspace_entries:
            for workspace_entry in workspace_entries:
                workspace_path = Path(workspace_entry.path)
                if workspace_entry.is_symlink() or _is_link_or_junction(workspace_path):
                    continue
                if not workspace_entry.is_dir(follow_symlinks=False):
                    continue
                workspace_id = self._storage_id(workspace_entry.name, label="workspace")
                drafts_root = workspace_path / "scratchpad" / "drafts"
                if not _require_descendant_directory(self.source_data_dir, drafts_root):
                    continue
                with os.scandir(drafts_root) as draft_entries:
                    for draft_entry in draft_entries:
                        draft_path = Path(draft_entry.path)
                        if draft_entry.is_symlink() or _is_link_or_junction(draft_path):
                            continue
                        if not draft_entry.is_dir(follow_symlinks=False):
                            continue
                        draft_id = draft_entry.name
                        if _DRAFT_ID_RE.fullmatch(draft_id) is None:
                            raise RuntimeError("Invalid draft ID during runtime migration")
                        manifest = _load_manifest(
                            draft_path / "manifest.json",
                            DraftScratchpadManifest,
                        )
                        if manifest.workspace_id != workspace_id or manifest.draft_id != draft_id:
                            raise RuntimeError(
                                "Scratchpad draft manifest does not match its storage path"
                            )
                        if manifest.owner_id != owner_id:
                            continue
                        _validate_regular_tree(draft_path)
                        target = (
                            self.target_data_dir
                            / "workspaces"
                            / workspace_id
                            / "scratchpad"
                            / "drafts"
                            / draft_id
                        )
                        self._validate_draft_target(
                            target,
                            workspace_id=workspace_id,
                            draft_id=draft_id,
                            owner_id=owner_id,
                        )
                        migrations.append((workspace_id, _TreeMigration(draft_path, target)))
        return migrations

    def _chat_scratchpad_migration(
        self,
        owner_id: str,
        workspace_id: Any,
        chat_id: Any,
    ) -> _TreeMigration | None:
        workspace_id = self._storage_id(workspace_id, label="workspace")
        chat_id = self._storage_id(chat_id, label="Chat")
        source = (
            self.source_data_dir / "workspaces" / workspace_id / "chats" / chat_id / "scratchpad"
        )
        if not _require_descendant_directory(self.source_data_dir, source):
            return None
        manifest = _load_manifest(source / "manifest.json", ChatScratchpadManifest)
        if (
            manifest.workspace_id != workspace_id
            or manifest.chat_id != chat_id
            or manifest.owner_id != owner_id
        ):
            raise RuntimeError("Chat Scratchpad manifest does not match its identity and owner")
        _validate_regular_tree(source)
        target = (
            self.target_data_dir / "workspaces" / workspace_id / "chats" / chat_id / "scratchpad"
        )
        self._validate_chat_target(
            target,
            workspace_id=workspace_id,
            chat_id=chat_id,
            owner_id=owner_id,
        )
        return _TreeMigration(source, target)

    def _copy_chat_message_files(self, source: Path, target: Path) -> None:
        if not _require_descendant_directory(self.source_data_dir, source):
            return
        _ensure_destination_directory(self.target_data_dir, target)
        with os.scandir(source) as entries:
            for entry in entries:
                if entry.name != "meta.json" and _SEGMENT_FILE_RE.fullmatch(entry.name) is None:
                    continue
                source_file = Path(entry.path)
                if (
                    entry.is_symlink()
                    or _is_link_or_junction(source_file)
                    or not entry.is_file(follow_symlinks=False)
                ):
                    raise RuntimeError(f"Unsafe Chat message file: {source_file}")
                if _SEGMENT_FILE_RE.fullmatch(entry.name):
                    marker = pending_segment_path(source_file)
                    if _lstat(marker) is not None:
                        # Publish the exclusion marker first, so interruption
                        # cannot expose an uncommitted compaction to rebuild.
                        _copy_regular_file(marker, pending_segment_path(target / entry.name))
                _copy_regular_file(source_file, target / entry.name)

    async def migrate_user(
        self,
        target_db: aiosqlite.Connection,
        user_id: str,
        *,
        migrate_unowned_memory: bool = False,
    ) -> dict[str, int]:
        """Import absent chats while preserving the authoritative destination.

        The caller holds the target storage lease. Rows publish in one SQLite
        transaction after complete files exist. Failed publication rolls back
        rows; identical prepared files can be reused by a later attempt.
        """
        try:
            if not target_db.in_transaction:
                await target_db.execute("BEGIN IMMEDIATE")
            return await self._migrate_user(
                target_db, user_id, migrate_unowned_memory=migrate_unowned_memory,
            )
        except BaseException:
            await target_db.rollback()
            raise

    async def _migrate_user(
        self, target_db: aiosqlite.Connection, user_id: str, *, migrate_unowned_memory: bool,
    ) -> dict[str, int]:
        async with self.source_db.execute(
            "SELECT id, user_id, workspace_id, title, status, is_pinned, metadata, extra, "
            "created_at, updated_at FROM chat WHERE user_id = ?",
            (user_id,),
        ) as cursor:
            chats = await cursor.fetchall()

        source_chats = chats
        chats = []
        for row in source_chats:
            self._storage_id(row["id"], label="chat")
            if row["workspace_id"]:
                self._storage_id(row["workspace_id"], label="workspace")
            async with target_db.execute(
                "SELECT user_id, workspace_id FROM chat WHERE id = ?", (row["id"],),
            ) as cursor:
                existing = await cursor.fetchone()
            if existing is None:
                chats.append(row)
            elif tuple(existing) != (row["user_id"], row["workspace_id"]):
                raise RuntimeError(f"Runtime migration chat ownership conflict: {row['id']}")
            # Existing same-owner Chats and their files/segments are canonical.

        draft_migrations = self._draft_migrations(user_id)
        chat_migrations: dict[str, _TreeMigration] = {}
        for row in chats:
            if not row["workspace_id"]:
                continue
            migration = self._chat_scratchpad_migration(
                user_id,
                row["workspace_id"],
                row["id"],
            )
            if migration is not None:
                chat_migrations[str(row["id"])] = migration

        workspace_ids = {row["workspace_id"] for row in source_chats if row["workspace_id"]}
        workspace_ids.update(workspace_id for workspace_id, _ in draft_migrations)
        if workspace_ids:
            placeholders = ",".join("?" for _ in workspace_ids)
            async with self.source_db.execute(
                "SELECT id, workspace_root, workspace_key, cwd, client_context, "
                "mcp_config_path, created_at, updated_at, last_accessed_at "
                f"FROM workspace WHERE id IN ({placeholders})",
                tuple(workspace_ids),
            ) as cursor:
                workspaces = list(await cursor.fetchall())
            if workspace_ids - {row["id"] for row in workspaces}:
                raise RuntimeError("Scratchpad migration references a missing workspace row")
            if workspaces:
                for row in workspaces:
                    async with target_db.execute(
                        "SELECT workspace_root, workspace_key FROM workspace WHERE id = ?",
                        (row["id"],),
                    ) as cursor:
                        existing = await cursor.fetchone()
                    # Registration rewrites a project's key; only folder and
                    # internal key are its identity.
                    if existing is not None and (existing[0], identity_key(existing[1])) != (
                        row["workspace_root"], identity_key(row["workspace_key"]),
                    ):
                        raise RuntimeError(f"Runtime migration workspace conflict: {row['id']}")
                await target_db.executemany(
                    "INSERT INTO workspace "
                    "(id, workspace_root, workspace_key, cwd, client_context, mcp_config_path, "
                    "created_at, updated_at, last_accessed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(id) DO NOTHING",
                    [tuple(row) for row in workspaces],
                )

        if chats:
            await target_db.executemany(
                "INSERT INTO chat "
                "(id, user_id, workspace_id, title, status, is_pinned, metadata, extra, "
                "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                [tuple(row) for row in chats],
            )

        segments_copied = 0
        for row in chats:
            chat_id = row["id"]
            workspace_id = row["workspace_id"]
            async with self.source_db.execute(
                "SELECT chat_id, seq, path, first_line_kind, context_info, created_at, is_active "
                "FROM chat_segment WHERE chat_id = ? ORDER BY seq",
                (chat_id,),
            ) as cursor:
                segments = list(await cursor.fetchall())
            if not segments:
                continue
            if workspace_id:
                source = self.source_data_dir / "workspaces" / workspace_id / "chats" / chat_id
                target = self.target_data_dir / "workspaces" / workspace_id / "chats" / chat_id
                self._copy_chat_message_files(source, target)
            await target_db.executemany(
                "INSERT INTO chat_segment "
                "(chat_id, seq, path, first_line_kind, context_info, created_at, is_active) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                [tuple(segment) for segment in segments],
            )
            segments_copied += len(segments)

        for _workspace_id, migration in draft_migrations:
            _copy_regular_tree(
                migration.source,
                migration.target,
                target_data_root=self.target_data_dir,
            )
        for migration in chat_migrations.values():
            _copy_regular_tree(
                migration.source,
                migration.target,
                target_data_root=self.target_data_dir,
            )

        global_memory_files = 0
        workspace_memory_files = 0
        customization_files = 0
        if migrate_unowned_memory:
            customization_files = _copy_customization_file(
                self.source_data_dir,
                self.target_data_dir,
            )
            global_memory_files = _copy_memory_files(
                self.source_data_dir / "memory",
                self.target_data_dir / "memory",
                source_data_root=self.source_data_dir,
                target_data_root=self.target_data_dir,
            )
            for raw_workspace_id in workspace_ids:
                workspace_id = self._storage_id(raw_workspace_id, label="workspace")
                workspace_memory_files += _copy_memory_files(
                    self.source_data_dir / "workspaces" / workspace_id / "memory",
                    self.target_data_dir / "workspaces" / workspace_id / "memory",
                    source_data_root=self.source_data_dir,
                    target_data_root=self.target_data_dir,
                )

        await target_db.commit()
        return {
            "chats": len(chats),
            "segments": segments_copied,
            "scratchpad_chats": len(chat_migrations),
            "scratchpad_drafts": len(draft_migrations),
            "global_memory_files": global_memory_files,
            "workspace_memory_files": workspace_memory_files,
            "customization_files": customization_files,
        }


__all__ = ["RuntimeScopeMigrator"]
