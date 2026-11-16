"""Path policy for the native file tools: which paths a tool may read or write.

Every path the model passes to ``ls``, ``read``, ``write``,
``edit``, ``glob`` and ``grep`` goes through one ``FilePathPolicy``:

- A relative path starts at the workspace root, and symlinks are followed, so
  every spelling of one file resolves to the same real path.
- Reads are allowed inside the allowed directories (the workspace, global
  skill roots, the Chat's Scratchpad and artifact roots, attached folders) and
  for exact Scratchpad input files. Protected runtime data (the data dir that
  holds manifests, transcripts and databases) is closed unless a subtree of it
  is projected explicitly: Scratchpad ``work``/inputs, the artifact root, a
  hand-off copy or MR checkout that is the Chat's own project, packaged skills.
- Writes are additionally refused under read-only roots (skills, Scratchpad
  inputs), for exact Scratchpad input files, and for paths reachable only
  through an attached folder.
- Two kinds of write skip the workspace edit approval: this run's Scratchpad
  ``work`` directory and existing artifact files.
- An absolute glob pattern splits into a search root and a relative tail.

Scope note: this covers the native file tools only. The ``execute`` tool runs
an opaque shell under the execute permission policy (safecmd read-only profile
plus approval), not under this path check, so this is not an OS security
boundary against an approved same-user process. Strong isolation for shell
execution needs a process sandbox from a future backend.
"""

from __future__ import annotations

import os
import sys
import unicodedata
from collections.abc import Sequence
from pathlib import Path

from local_runtime.persistence.artifact.artifact_store import is_artifact_entry

GLOB_METACHARS = frozenset("*?[")


#: ``_PC_CASE_SENSITIVE`` from macOS ``<sys/unistd.h>``; ``os.pathconf_names``
#: does not list it.
_PC_CASE_SENSITIVE = 11


def _caseless(name: str) -> str:
    """``name`` in Unicode canonical caseless form: ``NFD(casefold(NFD(name)))``.

    Default APFS volumes compare names this way (``σ`` is ``ς``, ``ß`` is
    ``ss``, and either normal form of ``é`` is one name), except for
    characters newer than Python's Unicode database. Folding more than a
    filesystem does only makes two files share a key: an extra wait for the
    lock, or a re-read.
    """
    return unicodedata.normalize("NFD", unicodedata.normalize("NFD", name).casefold())


def _darwin_case_sensitive(directory: Path, inherited: bool) -> bool:
    """Whether the macOS volume holding ``directory``'s entries tells ``a`` from ``A``.

    ``pathconf`` needs search permission only, never read access. A directory
    not created yet will be on its parent's volume (``inherited``). A volume
    that cannot say counts as case-insensitive, the macOS default.
    """
    try:
        return bool(os.pathconf(directory, _PC_CASE_SENSITIVE))
    except (FileNotFoundError, NotADirectoryError):
        return inherited
    except OSError:
        return False


def _darwin_identity(path: Path) -> str:
    """Each name folded unless the volume its directory is on is case-sensitive.

    Asked per directory, since volumes nest: a case-sensitive volume mounted
    at ``/Volumes/Data`` keeps the case of the names inside it, while
    ``Volumes`` and ``Data`` are names on the case-insensitive system volume.
    """
    parts = path.parts
    directory = Path(parts[0])
    sensitive = _darwin_case_sensitive(directory, inherited=False)
    key = [parts[0]]
    for name in parts[1:]:
        key.append(unicodedata.normalize("NFD", name) if sensitive else _caseless(name))
        directory = directory / name
        sensitive = _darwin_case_sensitive(directory, inherited=sensitive)
    return os.path.join(*key)


def file_identity(resolved: Path) -> str:
    """One key per file for an already resolved path.

    Case-folded on Windows and on macOS volumes that ignore case (the
    default), so ``Notes.md`` and ``notes.md`` share a key whether the file
    exists yet, can be read, or was renamed in case only. Linux keeps the
    path as is.
    """
    if sys.platform == "darwin":
        return _darwin_identity(resolved)
    if os.name == "nt":
        return _caseless(os.path.normcase(str(resolved)))
    return str(resolved)


def split_absolute_pattern(pattern: str) -> tuple[str, str] | None:
    """If ``pattern`` is absolute, split it into ``(base_dir, relative_tail)``.

    ``pathlib`` refuses absolute glob patterns, but the model naturally writes
    them because ``ls`` and ``read`` print absolute paths. The base dir is
    the longest leading run of segments without glob metacharacters; the tail
    is the remainder, suitable for ``Path(base_dir).glob(tail)``:

        ``/Users/x/repo/**/*.py`` → ``("/Users/x/repo", "**/*.py")``

    The tail is ``""`` when the pattern has no glob characters at all. Returns
    ``None`` if ``pattern`` is relative.
    """
    p = Path(pattern)
    if not p.is_absolute():
        return None

    parts = p.parts  # ("/", "Users", "x", "repo", "**", "*.py")
    split_index = 1  # ``parts[0]`` is the root ("/" or the drive)
    for idx in range(1, len(parts)):
        if any(ch in GLOB_METACHARS for ch in parts[idx]):
            break
        split_index = idx + 1

    base_dir = str(Path(*parts[:split_index])) or "/"
    tail_parts = parts[split_index:]
    if not tail_parts:
        return base_dir, ""
    return base_dir, str(Path(*tail_parts))


def _resolved(paths: Sequence[str | Path]) -> list[Path]:
    return [Path(path).resolve() for path in paths]


class FilePathPolicy:
    """The workspace root and every directory rule the native file tools obey.

    ``scratchpad_read_only_roots`` are folders attached to the Chat: readable,
    never writable through them, and replaced by each run's projection
    (``project_scratchpad_inputs``) together with the exact input files.
    """

    def __init__(
        self,
        root: str | Path,
        *,
        allowed_directories: Sequence[str | Path] | None = None,
        read_only_roots: Sequence[str | Path] = (),
        read_only_files: Sequence[str | Path] = (),
        scratchpad_read_only_roots: Sequence[str | Path] = (),
        protected_roots: Sequence[str | Path] = (),
        protected_read_only_roots: Sequence[str | Path] = (),
        protected_writable_roots: Sequence[str | Path] = (),
        artifact_root: str | Path | None = None,
    ) -> None:
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self._static_allowed = (
            _resolved(allowed_directories) if allowed_directories is not None else [self.root]
        )
        for directory in self._static_allowed:
            directory.mkdir(parents=True, exist_ok=True)
        self.read_only_roots = _resolved(read_only_roots)
        self.read_only_files = set(_resolved(read_only_files))
        self.scratchpad_read_only_roots = _resolved(scratchpad_read_only_roots)
        self.allowed_directories = self._allowed_with(self.scratchpad_read_only_roots)
        self.protected_roots = _resolved(protected_roots)
        self.protected_read_only_roots = _resolved(protected_read_only_roots)
        self.protected_writable_roots = _resolved(protected_writable_roots)
        # The user's artifact files (a writable root); edits to existing ones
        # skip the workspace edit approval (``artifact_file``).
        self.artifact_root = Path(artifact_root).resolve() if artifact_root is not None else None

    def _allowed_with(self, projected_roots: Sequence[Path]) -> list[Path]:
        return list(dict.fromkeys([*self._static_allowed, *projected_roots]))

    # ── Resolution ────────────────────────────────────────────────────────

    def resolve(self, path: str) -> Path:
        """``path`` as an absolute real path: relative to the root, symlinks followed.

        Raises ``PermissionError`` for a path the OS cannot resolve (an
        embedded NUL, a symlink loop on older Pythons), like any other path a
        tool may not use.
        """
        try:
            candidate = Path(path)
            return candidate.resolve() if candidate.is_absolute() else (self.root / candidate).resolve()
        except (OSError, RuntimeError, ValueError) as exc:
            raise PermissionError(f"Access denied: '{path}' cannot be resolved ({exc})") from exc

    def identity(self, path: str) -> str:
        """One key per file however the model spells it (see ``file_identity``)."""
        try:
            return file_identity(self.resolve(path))
        except PermissionError:
            return path

    # ── Read and write rules ──────────────────────────────────────────────

    def _protected_path_allowed(self, resolved: Path) -> bool:
        """Whether a protected control-plane path is explicitly projected.

        Scratchpad grants only exact immutable input files plus its two
        writable agent roots. A project the Runtime checked out into its data
        dir (a hand-off copy, an MR checkout) is projected writable as the
        Chat's own workspace. Global skill roots remain readable through the
        read-only-root contract. In particular, a workspace-level allow rule
        must never implicitly expose a nested runtime data dir.
        """
        if resolved in self.read_only_files:
            return True
        return any(
            resolved.is_relative_to(root)
            for root in (*self.protected_writable_roots, *self.protected_read_only_roots)
        )

    def readable(self, path: str) -> Path:
        """The real path a tool may read, or ``PermissionError`` saying why not."""
        resolved = self.resolve(path)
        if any(resolved.is_relative_to(root) for root in self.protected_roots):
            if not self._protected_path_allowed(resolved):
                roots = ", ".join(str(root) for root in self.protected_roots)
                raise PermissionError(
                    f"Access denied: '{path}' is inside protected runtime data ({roots})"
                )
        if resolved in self.read_only_files or any(
            resolved.is_relative_to(allowed) for allowed in self.allowed_directories
        ):
            return resolved
        allowed = ", ".join(str(directory) for directory in self.allowed_directories)
        raise PermissionError(
            f"Access denied: '{path}' is outside allowed directories ({allowed})"
        )

    def read_only_reason(self, resolved: Path, path: str) -> str | None:
        """Why a readable ``resolved`` path must not be modified, or ``None``.

        Exact Scratchpad input files and read-only roots always win. Attached
        folders grant read access without revoking any write access the
        workspace already had.
        """
        if resolved in self.read_only_files:
            return f"'{path}' is read-only: Scratchpad inputs cannot be modified."
        for root in self.read_only_roots:
            if resolved.is_relative_to(root):
                return f"'{path}' is read-only: files under '{root}' can be read but not modified."
        for root in self.scratchpad_read_only_roots:
            if resolved.is_relative_to(root) and not resolved.is_relative_to(self.root):
                return f"'{path}' is read-only: attached folders can be read but not modified."
        return None

    def writable(self, path: str) -> Path:
        """The real path a tool may write, or ``PermissionError`` saying why not."""
        resolved = self.readable(path)
        reason = self.read_only_reason(resolved, path)
        if reason is not None:
            raise PermissionError(reason)
        return resolved

    # ── Writes that skip the workspace edit approval ──────────────────────

    def _resolve_or_none(self, path: str) -> Path | None:
        try:
            return self.resolve(path)
        except PermissionError:
            return None

    def within(self, path: str, directory: Path) -> Path | None:
        """``path`` resolved, if it lies inside ``directory`` (symlinks followed).

        Following existing symlinks before the containment check means a link
        out of ``directory`` never counts as inside it.
        """
        resolved = self._resolve_or_none(path)
        if resolved is None:
            return None
        try:
            root = directory.resolve(strict=False)
        except (OSError, RuntimeError):
            return None
        return resolved if resolved.is_relative_to(root) else None

    def artifact_file(self, path: str) -> Path | None:
        """``path`` resolved, if it is an existing artifact file.

        Each artifact is the file with an artifact extension in an artifact's
        own folder (``<artifact_root>/<folder>/<file>``). New artifacts are made
        with ``create_artifact``, so only existing files qualify.
        """
        if self.artifact_root is None:
            return None
        resolved = self._resolve_or_none(path)
        if resolved is None:
            return None
        try:
            relative = resolved.relative_to(self.artifact_root)
        except ValueError:
            return None
        if len(relative.parts) != 2 or not is_artifact_entry(relative.as_posix()):
            return None
        return resolved if resolved.is_file() else None

    # ── Scratchpad projection ─────────────────────────────────────────────

    def projection_withdraws(
        self,
        *,
        files: Sequence[str | Path],
        directories: Sequence[str | Path],
    ) -> bool:
        """Whether projecting these inputs would withdraw anything readable now.

        An additive grant (a new attachment, or a parent covering an old
        folder) withdraws nothing.
        """
        projected_roots = _resolved(directories)
        return bool(self.read_only_files - set(_resolved(files))) or any(
            not any(root.is_relative_to(granted) for granted in projected_roots)
            for root in self.scratchpad_read_only_roots
        )

    def project_scratchpad_inputs(
        self,
        *,
        files: Sequence[str | Path],
        directories: Sequence[str | Path],
    ) -> None:
        """Install a run's exact input files and attached folders."""
        projected_roots = _resolved(directories)
        self.read_only_files = set(_resolved(files))
        self.scratchpad_read_only_roots = projected_roots
        self.allowed_directories = self._allowed_with(projected_roots)
