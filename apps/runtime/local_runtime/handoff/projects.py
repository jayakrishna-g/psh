"""Where hand-off projects live on this host.

Every project that takes part in a hand-off gets a stable ID that travels in
its archive. Each Runtime remembers, per ID, the folder that holds the project
on its host: the user's own folder for a project that started here, or one this
Runtime created under ``<data>/handoff-projects/<id>/<name>``, beside its other
Runtime-owned checkouts. Handing a project to a Space that has seen it before
updates that folder; handing it back returns it to where it started. Users
never choose a destination.

State lives in ``<data>/handoff/projects/<id>.json``. For a folder that is not
a Git checkout it also records each file's size and modification time at the
last transfer, so an update can tell files changed here since then (backed up
before they are replaced) from files the other machine deleted (removed).
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from local_runtime.handoff.archive import HandoffError, exclusive
from local_runtime.managed_projects import HANDOFF_PROJECTS_DIR
from local_runtime.persistence.files.atomic import atomic_replace

MANAGED_DIR = HANDOFF_PROJECTS_DIR
PROJECT_ID_RE = re.compile(r"^hp_[0-9a-f]{16}$")
_NAME_MAX = 128

#: ``relative path -> [size, mtime_ns]`` of the files at the last transfer.
SyncedFiles = dict[str, list[int]]


def _now() -> str:
    return datetime.now(UTC).isoformat()


def project_name(value: str) -> str:
    """A safe single folder name, keeping the source folder's own name."""

    name = value.strip()
    if (
        not name
        or name in {".", ".."}
        or len(name) > _NAME_MAX
        or any(char in name for char in '/\\:\0')
        or any(ord(char) < 32 for char in name)
    ):
        return "project"
    return name


def validate_project_id(value: object) -> str:
    if not isinstance(value, str) or not PROJECT_ID_RE.match(value):
        raise HandoffError("handoff_archive_invalid", "The hand-off project ID is invalid")
    return value


@dataclass
class HandoffProject:
    project_id: str
    path: str
    #: True when the folder was the user's own rather than created by a hand-off.
    origin: bool
    synced: SyncedFiles | None = None
    updated_at: str = field(default_factory=_now)


class HandoffProjects:
    """File-backed project registry for one Runtime data root."""

    def __init__(self, data_root: Path) -> None:
        self._root = data_root.resolve()
        self._state = data_root / "handoff" / "projects"

    @property
    def managed_root(self) -> Path:
        return self._root / MANAGED_DIR

    def backup_dir(self, project_id: str, stamp: str) -> Path:
        return self._root / "handoff" / "backups" / project_id / stamp

    @contextmanager
    def locked(self, project_id: str) -> Generator[None]:
        """Serialize transfers of one project into this Runtime."""

        with exclusive(
            f"project:{self._root}:{project_id}",
            code="handoff_project_busy",
            message="This project is already being handed off here; wait for it to finish",
        ):
            yield

    def load(self, project_id: str) -> HandoffProject | None:
        path = self._state / f"{validate_project_id(project_id)}.json"
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            return HandoffProject(**raw)
        except FileNotFoundError:
            return None
        except (OSError, TypeError, ValueError):
            # A damaged record only loses the remembered folder; the next
            # transfer creates a fresh copy instead of guessing.
            return None

    def find_by_path(self, folder: Path) -> HandoffProject | None:
        target = str(folder)
        if not self._state.is_dir():
            return None
        for path in sorted(self._state.glob("hp_*.json")):
            project = self.load(path.stem) if PROJECT_ID_RE.match(path.stem) else None
            if project is not None and project.path == target:
                return project
        return None

    def ensure_for(self, folder: Path) -> HandoffProject:
        """The project ID for a folder being handed off from this host."""

        existing = self.find_by_path(folder)
        if existing is not None:
            return existing
        project = HandoffProject(
            project_id=f"hp_{uuid.uuid4().hex[:16]}",
            path=str(folder),
            origin=not folder.is_relative_to(self.managed_root),
        )
        self.save(project)
        return project

    def save(self, project: HandoffProject) -> None:
        self._state.mkdir(parents=True, exist_ok=True)
        project.updated_at = _now()
        destination = self._state / f"{validate_project_id(project.project_id)}.json"
        temporary = destination.with_name(f".{destination.name}.{uuid.uuid4().hex}.tmp")
        temporary.write_text(json.dumps(asdict(project)), encoding="utf-8")
        atomic_replace(temporary, destination)

    def new_managed_path(self, project_id: str, name: str) -> Path:
        """A free folder for a fresh copy; the source folder's name is kept."""

        base = self.managed_root / validate_project_id(project_id)
        candidate = base / project_name(name)
        suffix = 2
        while _occupied(candidate):
            candidate = base / f"{project_name(name)}-{suffix}"
            suffix += 1
        return candidate


def _occupied(path: Path) -> bool:
    if path.is_symlink():
        return True
    if path.is_dir():
        return any(path.iterdir())
    return path.exists()
