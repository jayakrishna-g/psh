"""Artifacts live in the runtime data dir's ``artifacts/`` folder, one folder each.

An artifact is laid out like a small static site: its folder holds the file
(``ai-day/ai-day.poster.jsx``) and an ``assets/`` folder beside it for the
images and fonts it uses, which the file references by relative path
(``assets/logo.png``). ``create_artifact`` makes the folder and registers it;
after that the agent reads and edits the file with its regular file tools
(the folder is a writable root of every chat's file sandbox) and adds assets
with ``add_artifact_asset``. Artifacts belong to the user, not to a project:
they stay when the workspace that made them is cleaned up or deleted, so the
Artifacts page keeps everything the user ever made until they delete it
there. There is no version history: the files are the artifact.

What a file alone cannot say lives in one registry next to the folder
(``artifacts.json``, see ``file_layout.artifacts_index``): the artifact's id,
kind and title, the workspace and chat working on it, its last known web
share, and, for a copy of someone's shared artifact, which share it came
from. A registered file that was deleted by hand shows up as missing rather
than disappearing silently.

Folder and file names come from the title, the file's plus a kind-specific
extension: ``.md`` (document), ``.plan.md``, ``.html``, ``.jsx`` (react),
``.slides.jsx`` and ``.poster.jsx``.
"""

from __future__ import annotations

import json
import re
import shutil
import threading
import unicodedata
import uuid
from collections.abc import Callable
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, get_args

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.persistence.files.file_layout import artifacts_dir, artifacts_index

ArtifactKind = Literal["document", "html", "react", "slides", "poster", "plan"]
ARTIFACT_KINDS: tuple[str, ...] = get_args(ArtifactKind)

# A rich HTML dashboard with inline data is typically well under 200 KB; this
# bounds a runaway generation without getting in the way of real pages.
MAX_ARTIFACT_BYTES = 2 * 1024 * 1024
MAX_TITLE_CHARS = 120
_MAX_SLUG_CHARS = 60

_ARTIFACT_ID_RE = re.compile(r"^art_[0-9a-f]{10}$")
EXTENSIONS: dict[str, str] = {
    "document": ".md",
    "plan": ".plan.md",
    "html": ".html",
    "react": ".jsx",
    "slides": ".slides.jsx",
    "poster": ".poster.jsx",
}
# Each artifact's ``file_name`` is ``<folder>/<file>``.
_REGISTRY_VERSION = 1

ASSETS_DIR = "assets"
# What an artifact's ``assets/`` may hold, by extension: images and fonts.
ASSET_MEDIA_TYPES: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
}
MAX_ASSET_BYTES = 10 * 1024 * 1024
MAX_ASSETS_BYTES = 25 * 1024 * 1024
MAX_ASSETS = 60
_ASSET_PATH_RE = re.compile(r"^assets/(?:[\w.-]+/){0,3}[\w.-]+$", re.UNICODE)

# Registry writes are read-modify-write; chats in one runtime share the file.
_REGISTRY_LOCKS: dict[Path, threading.Lock] = {}
_REGISTRY_LOCKS_GUARD = threading.Lock()


def _registry_lock(path: Path) -> threading.Lock:
    with _REGISTRY_LOCKS_GUARD:
        return _REGISTRY_LOCKS.setdefault(path, threading.Lock())


class ArtifactError(ValueError):
    """The request cannot be applied; the message is safe to show the agent."""


@dataclass(frozen=True, slots=True)
class ArtifactShareState:
    """What this runtime last learned about the artifact's web share link."""

    share_id: str
    url: str
    visibility: str


@dataclass(frozen=True, slots=True)
class ArtifactSource:
    """What a copy was made from, as it was when copied: someone's shared
    artifact (``share_id``), or one of the user's own (``artifact_id``, a fork)."""

    title: str
    share_id: str | None = None
    owner_name: str | None = None
    artifact_id: str | None = None


@dataclass(frozen=True, slots=True)
class ArtifactRecord:
    artifact_id: str
    kind: str
    title: str
    # The file's name inside the artifacts folder; it keeps its name when the
    # artifact is renamed.
    file_name: str
    # The workspace and chat working on it: the ones that made it, or the last
    # chat it was handed to for editing. Both may outlive their workspace.
    workspace_id: str | None
    chat_id: str | None
    created_at: str
    share: ArtifactShareState | None = None
    # Set on a copy: of someone's shared artifact, or a fork of the user's own.
    source: ArtifactSource | None = None
    # An ``html`` artifact that is a report or document to read rather than a
    # page or app: listed and shown with the documents.
    report: bool = False
    # What the web client keys the artifact's link by, frozen the first time
    # the artifact moves to another chat so its link survives the move. None
    # means "derive it" (see ``share_key``).
    share_key: str | None = None


@dataclass(frozen=True, slots=True)
class ArtifactAsset:
    """A file in an artifact's ``assets/`` folder, by the path the artifact uses for it."""

    path: str
    media_type: str
    size_bytes: int


@dataclass(frozen=True, slots=True)
class ArtifactFile:
    """A registered artifact and the state of its file right now."""

    record: ArtifactRecord
    path: Path
    exists: bool
    updated_at: str
    size_bytes: int
    content: str | None = None
    # Images and fonts in its ``assets/`` folder.
    asset_count: int = 0


def share_key(record: ArtifactRecord) -> str:
    """The id the web client keys the artifact's link by (one link per owner, key, artifact).

    The chat that made it (or its workspace) until the artifact first moves to
    another chat; from then on the key frozen at that move.
    """
    if record.share_key:
        return record.share_key
    if record.chat_id:
        return record.chat_id
    return f"workspace:{record.workspace_id}" if record.workspace_id else "artifacts"


def is_artifact_id(value: str) -> bool:
    return bool(_ARTIFACT_ID_RE.fullmatch(value))


def is_artifact_file_name(name: str) -> bool:
    """Whether ``name`` could be an artifact's file name (a known extension, no path)."""
    return "/" not in name and "\\" not in name and name.endswith(tuple(EXTENSIONS.values()))


def is_artifact_entry(file_name: str) -> bool:
    """Whether a registry ``file_name`` is ``<folder>/<file>``: one folder, then an artifact file."""
    folder, _, name = file_name.partition("/")
    return bool(folder) and folder not in {".", ".."} and "\\" not in folder and is_artifact_file_name(name)


def asset_media_type(path: str) -> str | None:
    """The media type of an asset path the artifact may use, or None when it may not."""
    if not _ASSET_PATH_RE.fullmatch(path) or ".." in path.split("/"):
        return None
    return ASSET_MEDIA_TYPES.get(Path(path).suffix.lower())


def asset_name(name: str) -> str:
    """A safe file name for an asset: the stem slugged, the extension kept (lower case)."""
    stem, suffix = Path(name).stem, Path(name).suffix.lower()
    if suffix not in ASSET_MEDIA_TYPES:
        raise ArtifactError(
            f"assets must be images or fonts ({', '.join(sorted(ASSET_MEDIA_TYPES))}), not {suffix or 'a file without an extension'}"
        )
    return f"{slugify(stem)}{suffix}"


def predicted_file_name(kind: str, title: str) -> str:
    """The file ``create_artifact`` writes (before any ``-2`` suffix for a taken name)."""
    return f"{slugify(title)}{EXTENSIONS.get(kind, '.txt')}"


def slugify(title: str) -> str:
    """A file-name stem from a title: letters and digits (any script), dashes elsewhere."""
    normalized = unicodedata.normalize("NFKC", title).lower()
    slug = re.sub(r"[^\w]+", "-", normalized, flags=re.UNICODE).strip("-_")
    return slug[:_MAX_SLUG_CHARS].strip("-_") or "artifact"


class ArtifactStore:
    """The user's artifact files and their registry, in one runtime data dir."""

    def __init__(self, data_root: Path) -> None:
        self._data_root = data_root
        self._dir = artifacts_dir(data_root)
        self._index = artifacts_index(data_root)

    @property
    def directory(self) -> Path:
        """The folder holding the artifacts' folders; the agent's file tools may edit inside it."""
        return self._dir

    def ensure_directory(self) -> Path:
        self._dir.mkdir(parents=True, exist_ok=True)
        return self._dir.resolve()

    def create(
        self,
        *,
        workspace_id: str | None,
        chat_id: str | None,
        kind: str,
        title: str,
        content: str,
        source: ArtifactSource | None = None,
        assets: dict[str, bytes] | None = None,
        report: bool = False,
    ) -> ArtifactFile:
        """Make the artifact's folder with its file (and any ``assets``, by ``assets/…`` path)."""
        if kind not in ARTIFACT_KINDS:
            raise ArtifactError(f"kind must be one of {', '.join(ARTIFACT_KINDS)}")
        title = _clean_title(title)
        if not content.strip():
            raise ArtifactError("content must not be empty")
        if len(content.encode("utf-8")) > MAX_ARTIFACT_BYTES:
            raise ArtifactError(
                f"artifact content is over the {MAX_ARTIFACT_BYTES // (1024 * 1024)} MB limit"
            )
        checked_assets = _checked_assets(assets or {})
        root = self.ensure_directory()
        with _registry_lock(self._index):
            records = self._load()
            taken = {record.file_name.partition("/")[0] for record in records}
            folder_name = _free_folder(root, taken, slugify(title))
            folder = root / folder_name
            (folder / ASSETS_DIR).mkdir(parents=True)
            file_name = f"{folder_name}{EXTENSIONS[kind]}"
            _write_text(folder / file_name, content)
            for path, data in checked_assets.items():
                _write_bytes(folder / path, data)
            record = ArtifactRecord(
                artifact_id=f"art_{uuid.uuid4().hex[:10]}",
                kind=kind,
                title=title,
                file_name=f"{folder_name}/{file_name}",
                workspace_id=workspace_id,
                chat_id=chat_id,
                created_at=_now(),
                source=source,
                report=report and kind == "html",
            )
            records.append(record)
            self._save(records)
        return self._file(record, with_content=True)

    def list_artifacts(self, *, workspace_id: str | None = None) -> list[ArtifactFile]:
        """Every artifact (or those made in one workspace), most recently changed first."""
        files = [
            self._file(record)
            for record in self._load()
            if workspace_id is None or record.workspace_id == workspace_id
        ]
        return sorted(files, key=lambda file: file.updated_at, reverse=True)

    def get(self, artifact_id: str, *, with_content: bool = True) -> ArtifactFile | None:
        record = self._record(artifact_id)
        return self._file(record, with_content=with_content) if record is not None else None

    def find_by_path(self, path: str | Path) -> ArtifactRecord | None:
        """The artifact whose file (or folder) ``path`` is, if any."""
        try:
            resolved = Path(path).expanduser().resolve(strict=False)
            relative = resolved.relative_to(self._dir.resolve(strict=False))
        except (OSError, RuntimeError, ValueError):
            return None
        parts = relative.parts
        if len(parts) == 1:
            return next((r for r in self._load() if r.file_name.partition("/")[0] == parts[0]), None)
        if len(parts) == 2:
            return next((r for r in self._load() if r.file_name == "/".join(parts)), None)
        return None

    def assets(self, record: ArtifactRecord) -> list[ArtifactAsset]:
        """The artifact's assets (images and fonts under ``assets/``), by path."""
        folder = self._folder(record)
        if folder is None:
            return []
        assets_root = folder / ASSETS_DIR
        if not assets_root.is_dir():
            return []
        found: list[ArtifactAsset] = []
        for file in sorted(assets_root.rglob("*")):
            if file.is_symlink() or not file.is_file():
                continue
            path = file.relative_to(folder).as_posix()
            media_type = asset_media_type(path)
            if media_type is not None:
                found.append(ArtifactAsset(path=path, media_type=media_type, size_bytes=file.stat().st_size))
        return found[:MAX_ASSETS]

    def read_asset(self, record: ArtifactRecord, path: str) -> bytes | None:
        """One asset's bytes by its ``assets/…`` path; None when it is not one."""
        folder = self._folder(record)
        if folder is None or asset_media_type(path) is None:
            return None
        target = (folder / path).resolve(strict=False)
        if not target.is_relative_to(folder) or target.is_symlink() or not target.is_file():
            return None
        return target.read_bytes()

    def read_assets(self, record: ArtifactRecord) -> dict[str, bytes]:
        """Every asset's bytes, by path."""
        return {
            asset.path: data
            for asset in self.assets(record)
            if (data := self.read_asset(record, asset.path)) is not None
        }

    def add_asset(self, artifact_id: str, name: str, data: bytes) -> tuple[ArtifactFile, ArtifactAsset]:
        """Put an image or font in the artifact's ``assets/``, replacing one of that name."""
        record = self._record(artifact_id)
        folder = self._folder(record) if record is not None else None
        if record is None or folder is None:
            raise ArtifactError(f"there is no artifact {artifact_id!r}")
        path = f"{ASSETS_DIR}/{asset_name(name)}"
        existing = {asset.path: asset.size_bytes for asset in self.assets(record)}
        existing.pop(path, None)
        _checked_assets({path: data}, already=existing)
        _write_bytes(folder / path, data)
        asset = ArtifactAsset(path=path, media_type=ASSET_MEDIA_TYPES[Path(path).suffix], size_bytes=len(data))
        return self._file(record), asset

    def set_share(self, artifact_id: str, share: ArtifactShareState | None) -> None:
        """Record (or clear) the artifact's web share; an unknown artifact is ignored."""
        self._update(artifact_id, lambda record: replace(record, share=share))

    def rename(self, artifact_id: str, title: str) -> ArtifactFile | None:
        """Give the artifact a new title; its file keeps its name. None when unknown."""
        cleaned = _clean_title(title)
        record = self._update(artifact_id, lambda record: replace(record, title=cleaned))
        return self._file(record) if record is not None else None

    def assign(self, artifact_id: str, *, workspace_id: str, chat_id: str) -> ArtifactFile | None:
        """Hand the artifact to the chat that will work on it next. None when unknown.

        That chat's workspace then lists it (Artifacts panel, ``list_artifacts``),
        and "Open in chat" goes there.
        """
        record = self._update(
            artifact_id,
            lambda record: replace(
                record, workspace_id=workspace_id, chat_id=chat_id, share_key=share_key(record)
            ),
        )
        return self._file(record) if record is not None else None

    def _update(
        self, artifact_id: str, change: Callable[[ArtifactRecord], ArtifactRecord]
    ) -> ArtifactRecord | None:
        """Apply ``change`` to one record under the registry lock; the record after, or None."""
        with _registry_lock(self._index):
            records = self._load()
            for index, record in enumerate(records):
                if record.artifact_id != artifact_id:
                    continue
                updated = change(record)
                if updated != record:
                    records[index] = updated
                    self._save(records)
                return updated
        return None

    def delete(self, artifact_id: str) -> ArtifactRecord | None:
        """Forget the artifact and delete its folder; returns what was deleted."""
        with _registry_lock(self._index):
            records = self._load()
            record = next((r for r in records if r.artifact_id == artifact_id), None)
            if record is None:
                return None
            folder = self._folder(record)
            if folder is not None and folder.is_dir():
                shutil.rmtree(folder)
            self._save([r for r in records if r.artifact_id != artifact_id])
        return record

    def _record(self, artifact_id: str) -> ArtifactRecord | None:
        if not is_artifact_id(artifact_id):
            return None
        return next((r for r in self._load() if r.artifact_id == artifact_id), None)

    def _folder(self, record: ArtifactRecord) -> Path | None:
        """The record's folder; registry names are never trusted to stay in ``artifacts/``."""
        if not is_artifact_entry(record.file_name):
            return None
        root = self._dir.resolve(strict=False)
        folder = (root / record.file_name.partition("/")[0]).resolve(strict=False)
        return folder if folder.parent == root else None

    def _target(self, record: ArtifactRecord) -> Path | None:
        """The record's file, inside its folder."""
        folder = self._folder(record)
        if folder is None:
            return None
        target = (folder / record.file_name.partition("/")[2]).resolve(strict=False)
        return target if target.parent == folder else None

    def _file(self, record: ArtifactRecord, *, with_content: bool = False) -> ArtifactFile:
        target = self._target(record)
        path = target if target is not None else self._dir / record.file_name
        if target is None or not target.is_file():
            return ArtifactFile(
                record=record,
                path=path,
                exists=False,
                updated_at=record.created_at,
                size_bytes=0,
            )
        stat = target.stat()
        return ArtifactFile(
            record=record,
            path=target,
            exists=True,
            updated_at=datetime.fromtimestamp(stat.st_mtime, UTC).isoformat(),
            size_bytes=stat.st_size,
            content=target.read_text(encoding="utf-8", errors="replace") if with_content else None,
            asset_count=len(self.assets(record)),
        )

    def _load(self) -> list[ArtifactRecord]:
        if not self._index.is_file():
            return []
        try:
            data = json.loads(self._index.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        records: list[ArtifactRecord] = []
        for item in data.get("artifacts", []) if isinstance(data, dict) else []:
            record = _record_from_dict(item)
            if record is not None:
                records.append(record)
        return records

    def _save(self, records: list[ArtifactRecord]) -> None:
        self._index.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._index.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(
                {"version": _REGISTRY_VERSION, "artifacts": [asdict(r) for r in records]}, indent=2
            ),
            encoding="utf-8",
        )
        atomic_replace(tmp, self._index)


def _free_folder(root: Path, taken: set[str], stem: str) -> str:
    """``<stem>``, numbered when a folder, a file or a registered artifact already has that name."""
    for attempt in range(1, 1000):
        name = stem if attempt == 1 else f"{stem}-{attempt}"
        if name not in taken and not (root / name).exists():
            return name
    raise ArtifactError("too many artifacts with this title; choose a different title")


def _write_text(target: Path, content: str) -> None:
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_text(content, encoding="utf-8")
    atomic_replace(tmp, target)


def _write_bytes(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".tmp")
    tmp.write_bytes(data)
    atomic_replace(tmp, target)


def _checked_assets(assets: dict[str, bytes], *, already: dict[str, int] | None = None) -> dict[str, bytes]:
    """``assets`` if each is an allowed type and size and, with ``already``, they all fit."""
    sizes = dict(already or {})
    for path, data in assets.items():
        if asset_media_type(path) is None:
            raise ArtifactError(
                f"{path!r} is not an asset: use assets/<name> with an image or font extension "
                f"({', '.join(sorted(ASSET_MEDIA_TYPES))})"
            )
        if not data:
            raise ArtifactError(f"{path} is empty")
        if len(data) > MAX_ASSET_BYTES:
            raise ArtifactError(f"{path} is over the {MAX_ASSET_BYTES // (1024 * 1024)} MB limit for an asset")
        sizes[path] = len(data)
    if len(sizes) > MAX_ASSETS:
        raise ArtifactError(f"an artifact can have at most {MAX_ASSETS} assets")
    if sum(sizes.values()) > MAX_ASSETS_BYTES:
        raise ArtifactError(f"an artifact's assets can total at most {MAX_ASSETS_BYTES // (1024 * 1024)} MB")
    return assets


def _clean_title(title: str) -> str:
    cleaned = " ".join(title.split())
    if not cleaned:
        raise ArtifactError("title must not be empty")
    return cleaned[:MAX_TITLE_CHARS]


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _optional(data: dict[str, object], key: str) -> str | None:
    value = data.get(key)
    return str(value) if value else None


def _record_from_dict(data: object) -> ArtifactRecord | None:
    if not isinstance(data, dict):
        return None
    try:
        share = data.get("share")
        source = data.get("source")
        record = ArtifactRecord(
            artifact_id=str(data["artifact_id"]),
            kind=str(data["kind"]),
            title=str(data["title"]),
            file_name=str(data["file_name"]),
            workspace_id=_optional(data, "workspace_id"),
            chat_id=_optional(data, "chat_id"),
            created_at=str(data["created_at"]),
            share_key=_optional(data, "share_key"),
            report=data.get("report") is True and data.get("kind") == "html",
            share=(
                ArtifactShareState(
                    share_id=str(share["share_id"]),
                    url=str(share["url"]),
                    visibility=str(share.get("visibility") or "link"),
                )
                if isinstance(share, dict)
                else None
            ),
            source=(
                ArtifactSource(
                    title=str(source["title"]),
                    share_id=_optional(source, "share_id"),
                    owner_name=_optional(source, "owner_name"),
                    artifact_id=_optional(source, "artifact_id"),
                )
                if isinstance(source, dict)
                else None
            ),
        )
    except (KeyError, TypeError, ValueError):
        return None
    if not is_artifact_id(record.artifact_id) or record.kind not in ARTIFACT_KINDS:
        return None
    return record if is_artifact_entry(record.file_name) else None
