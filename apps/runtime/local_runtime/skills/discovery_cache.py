"""Reuse a skill directory's discovered skills until something discovery reads changes.

Discovering a directory globs every skill folder for resources and scripts,
resolves each path and parses every ``SKILL.md``: about 0.6 s of CPU for the
~100 skills a typical install sees. Workspaces, ``/api/skills`` and each
``SkillsToolset`` build asked for it again every time.

The fingerprint covers exactly what discovery (``pydantic_ai_skills``) reads:

- which folders the ``SKILL.md`` search reaches: ``max_depth`` levels below
  the root, following symlinked folders as its ``glob('*/…')`` patterns do,
  but not entering hidden folders (see :func:`hidden_folder`);
- each ``SKILL.md`` found there: mtime, size and inode;
- every folder inside a skill folder, which discovery lists for resources:
  their mtimes, without following symlinks (as ``rglob`` does not), and
  skipping ``SKIPPED_SKILL_SUBDIRS`` as discovery does;
- the skill's ``scripts`` folder, followed if it is a symlink, as discovery's
  script search follows it.

Discovery records resources and scripts as paths and reads them when used, so
a folder gaining, losing or renaming an entry (its mtime) and a ``SKILL.md``
edit are the only changes that alter what it returns. The one change the
fingerprint can miss is a ``SKILL.md`` overwritten in place with the same size,
inode and mtime where ctime does not move either (Windows, where ctime is the
creation time): watcher and manual reloads therefore rescan (``force``) rather
than trust it. Permission bits are part of every entry, since discovery skips
what it cannot read.

The cache holds plain data (``toolset._SkillSpec``); every build creates its own
``Skill``, resource and script objects, so nothing one toolset does reaches
another. A result from a scan that could not read some ``SKILL.md`` is not
kept. A malformed skill's skip warning is logged once per change rather than on
every build.
"""

from __future__ import annotations

import os
import threading
from collections import OrderedDict
from collections.abc import Callable, Collection, Hashable, Iterator
from pathlib import Path
from typing import TypeVar, cast

T = TypeVar("T")

_SKILL_FILE = "SKILL.md"
_MAX_ENTRIES = 64

#: Folders inside a skill folder that are never its resources or scripts:
#: dependencies, version control and caches a cloned or installed skill can
#: carry (one node_modules is tens of thousands of folders). Discovery
#: (``skills/toolset.py``) and the fingerprint both skip them.
SKIPPED_SKILL_SUBDIRS = frozenset({
    ".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv", "venv",
    ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox",
})

Fingerprint = tuple[tuple[str, int, int, int], ...]


def hidden_folder(name: str) -> bool:
    """Whether the ``SKILL.md`` search leaves this folder below a root unentered.

    Dot-folders hold what is not installed: tools park deleted skills in
    ``.trash`` (``~/.agents/skills/.trash/<id>/<skill>``), and ``.git`` and
    caches hold copies. The library's globs enter them, so a deleted skill was
    still offered. A root that is itself hidden (``~/.cairnly/skills``) is searched
    as usual; only folders below it are skipped.
    """
    return name.startswith(".")


def walk_tree(
    top: str,
    errors: list[OSError],
    *,
    skip: frozenset[str] = frozenset(),
    skip_hidden: bool = False,
) -> Iterator[tuple[str, list[str], list[str]]]:
    """``os.walk(top, followlinks=False)`` that records every error it meets.

    ``os.walk`` reports a folder it cannot list through ``onerror`` but
    silently counts an entry whose type cannot be read as a file, so a
    transient metadata error (NFS, FUSE) could drop a whole subtree from a
    scan that then looks complete. Yields ``(folder, dirs, files)`` top-down
    with sorted names; ``dirs`` lists every folder (symlinked ones too) but
    only real ones not in ``skip`` (nor hidden, with ``skip_hidden``) are
    entered, as ``rglob`` enters them.
    """
    stack = [top]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                entries = list(it)
        except OSError as exc:
            errors.append(exc)
            continue
        dirs: list[str] = []
        files: list[str] = []
        enter: list[str] = []
        for entry in entries:
            try:
                if entry.is_dir():
                    dirs.append(entry.name)
                    if (
                        entry.name not in skip
                        and not (skip_hidden and hidden_folder(entry.name))
                        and not entry.is_symlink()
                    ):
                        enter.append(entry.name)
                else:
                    files.append(entry.name)
            except OSError as exc:
                errors.append(exc)
        dirs.sort()
        files.sort()
        yield current, dirs, files
        stack.extend(os.path.join(current, name) for name in sorted(enter, reverse=True))


def _stat(path: str, errors: list[OSError]) -> os.stat_result | None:
    """``os.stat(path)``, ``None`` if absent; any other error is recorded."""
    try:
        return os.stat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError as exc:
        errors.append(exc)
        return None


def _identity(info: os.stat_result, *, changed: bool = False) -> int:
    """What a path is: device, inode and permission bits; ``changed`` adds ctime.

    Permissions matter because discovery skips what it cannot read: a
    ``chmod`` changes neither mtime nor size. ctime moves on any write or
    metadata change even when mtime is restored (POSIX; on Windows it is the
    creation time), so for ``SKILL.md`` it also catches timestamp-preserving
    edits. Searched folders leave it out: unrelated files written into them
    must not invalidate the cache.
    """
    parts = (info.st_dev, info.st_ino, info.st_mode)
    return hash((*parts, info.st_ctime_ns) if changed else parts)


def _skill_folder_tree(folder: str, entries: list[tuple[str, int, int, int]], errors: list[OSError]) -> None:
    """Folder mtimes inside a skill folder, as discovery reads it."""
    # Scripts: ``*.py`` in the folder (its own mtime, below) and in
    # ``scripts/``, which discovery follows even when it is a symlink.
    scripts = os.path.join(folder, "scripts")
    info = _stat(scripts, errors)
    if info is not None:
        entries.append((scripts + os.sep, info.st_mtime_ns, 0, _identity(info)))
    for current, _dirs, _files in walk_tree(folder, errors, skip=SKIPPED_SKILL_SUBDIRS):
        info = _stat(current, errors)
        if info is not None:
            entries.append((current, info.st_mtime_ns, 0, _identity(info)))


def directory_fingerprint(root: Path, max_depth: int | None = 3) -> Fingerprint | None:
    """Stats that change whenever discovering ``root`` could return something new.

    ``None`` when ``root`` is not a readable directory, or when anything in
    it could not be read: a fingerprint missing part of the tree must never
    vouch for a cached scan.
    """
    try:
        if not os.path.isdir(root):
            return None
    except OSError:
        return None
    errors: list[OSError] = []
    entries: list[tuple[str, int, int, int]] = []
    skill_folders: list[str] = []
    top = os.fspath(root)
    if max_depth is None:
        # ``**/SKILL.md``: every real folder, symlinked ones not entered.
        searched = [current for current, _dirs, _files in walk_tree(top, errors, skip_hidden=True)]
    else:
        # ``*/…/SKILL.md`` patterns: symlinked folders followed, every path
        # visited as glob visits it (aliases too; the depth bounds loops).
        searched = []
        level = [top]
        for depth in range(max_depth + 1):
            searched.extend(level)
            if depth == max_depth:
                break
            next_level: list[str] = []
            for folder in level:
                try:
                    with os.scandir(folder) as it:
                        children = list(it)
                except OSError as exc:
                    errors.append(exc)
                    continue
                for child in children:
                    try:
                        if child.is_dir() and not hidden_folder(child.name):
                            next_level.append(child.path)
                    except OSError as exc:
                        errors.append(exc)
            level = sorted(next_level)
    for path in searched:
        info = _stat(path, errors)
        if info is None:
            continue
        # Which folders the search reaches, and what each path points at (a
        # retargeted alias changes this), is all the search depends on; an
        # unrelated file written into a searched folder is no change.
        entries.append((path, 0, 0, _identity(info)))
        skill_md = os.path.join(path, _SKILL_FILE)
        skill = _stat(skill_md, errors)
        if skill is not None:
            entries.append((skill_md, skill.st_mtime_ns, skill.st_size, _identity(skill, changed=True)))
            skill_folders.append(path)
    for folder in skill_folders:
        _skill_folder_tree(folder, entries, errors)
    if errors:
        return None
    entries.sort()
    return tuple(entries)


def skill_files(fingerprint: Fingerprint) -> set[str]:
    """The ``SKILL.md`` paths a fingerprint saw."""
    return {entry[0] for entry in fingerprint if os.path.basename(entry[0]) == _SKILL_FILE}


class SkillDirectoryCache:
    """Discovered skills per directory, kept while its fingerprint holds."""

    def __init__(self, max_entries: int = _MAX_ENTRIES) -> None:
        self._entries: OrderedDict[Hashable, tuple[Fingerprint, object]] = OrderedDict()
        # Bumped by every forced scan of a key: a scan only stores its result
        # if no forced scan of the same key began after it did, so a slow scan
        # that read the old files cannot overwrite a refresh that read the new.
        # Never dropped (not on eviction, not on clear): an in-flight scan must
        # still find the newer generation. One int per skill folder ever
        # force-refreshed.
        self._generations: dict[Hashable, int] = {}
        # One per key, like the generations: unforced lookups of a key take
        # turns (see get_or_discover).
        self._key_locks: dict[Hashable, threading.Lock] = {}
        self._lock = threading.Lock()
        self._max_entries = max_entries

    def get_or_discover(
        self,
        root: Path,
        key: Hashable,
        discover: Callable[[], tuple[T, Collection[str] | None]],
        *,
        max_depth: int | None = 3,
        force: bool = False,
    ) -> T:
        """``discover()``'s result for ``root``, reused until its fingerprint changes.

        ``discover`` returns ``(result, found)``: ``found`` is every ``SKILL.md``
        path the scan found, read or not, or ``None`` when it could not read
        everything. The result is always returned, but kept only from a
        complete scan of an unchanged directory. ``force`` rescans even when
        the fingerprint matches, and keeps the fresh result.
        """
        if force:
            with self._lock:
                # First, whatever happens next: a forced scan means the cached
                # entry may be stale in a way the fingerprint cannot show, so
                # it must not survive this call even if the scan below cannot
                # be fingerprinted or cached.
                generation = self._generations.get(key, 0) + 1
                self._generations[key] = generation
                self._entries.pop(key, None)
            # Never queued behind the older scan it supersedes.
            return self._lookup(root, key, discover, max_depth, generation, use_cached=False)
        with self._lock:
            key_lock = self._key_locks.setdefault(key, threading.Lock())
        # Unforced lookups of a key take turns: several workspaces starting at
        # once all want the global and bundled folders, and each would
        # otherwise scan them in parallel. The ones that waited find the first
        # one's result cached.
        with key_lock:
            with self._lock:
                generation = self._generations.get(key, 0)
            return self._lookup(root, key, discover, max_depth, generation, use_cached=True)

    def _lookup(
        self,
        root: Path,
        key: Hashable,
        discover: Callable[[], tuple[T, Collection[str] | None]],
        max_depth: int | None,
        generation: int,
        *,
        use_cached: bool,
    ) -> T:
        before = directory_fingerprint(root, max_depth)
        if before is None:
            return discover()[0]
        if use_cached:
            with self._lock:
                cached = self._entries.get(key)
                if (
                    cached is not None
                    and cached[0] == before
                    and self._generations.get(key, 0) == generation
                ):
                    self._entries.move_to_end(key)
                    # An entry holds what its key's discover() returned.
                    return cast("T", cached[1])
        result, found = discover()
        # Keep only a complete scan of what was fingerprinted: one that found
        # every SKILL.md the fingerprint saw (not one missing a skill renamed
        # away and back while it ran), and after which the directory still
        # fingerprints the same (a change during the scan may not be in it).
        unchanged = (
            found is not None
            and set(found) == skill_files(before)
            and directory_fingerprint(root, max_depth) == before
        )
        with self._lock:
            if self._generations.get(key, 0) != generation:
                return result  # a later forced scan owns this key now
            if not unchanged:
                self._entries.pop(key, None)
                return result
            self._entries[key] = (before, result)
            self._entries.move_to_end(key)
            while len(self._entries) > self._max_entries:
                self._entries.popitem(last=False)
        return result

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


skill_directory_cache = SkillDirectoryCache()
