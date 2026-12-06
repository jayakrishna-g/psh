"""Read, validate, digest and pack skill archives.

Marketplace (import and approval) and the local runtime (install) both call
this module, so a skill's identity is computed by exactly one implementation.

Digest byte format (version 1)
------------------------------
``content_digest`` hashes, with SHA-256, the ASCII header line
``zod-skill-content-v1\\n`` followed by one record per file, files ordered by
the UTF-8 bytes of their path::

    <path as UTF-8> 0x00 <sha256 of file bytes, lowercase hex> <mode> 0x0A

``<mode>`` is ``x`` when any execute bit is set in the tar entry, else ``-``.
Paths are relative to the skill folder, use ``/`` separators, and are taken
from archive entry names exactly as stored -- never re-read from disk, where
Windows separators or macOS Unicode normalization would change them.
``license_digest`` uses the same records under the header
``zod-skill-license-v1\\n``. Both return ``"sha256:<hex>"``.

Our copy (``pack_skill_archive``)
---------------------------------
A gzipped tar of the skill folder's files only: paths relative to the skill
folder (no wrapper folder, no ``./``), sorted by their UTF-8 bytes, regular
files only, ``mtime=0``, ``uid=gid=0``, empty owner names, mode ``0o755`` for
executables else ``0o644``, and a gzip header with ``mtime=0`` and no file
name. The same files always give the same bytes, so the archive's sha256
names it in storage. Runtimes read it with ``read_skill_archive(...,
source_path="", strip_root=False)``.

Skills users upload as a .zip are read with ``read_skill_zip``, under the
same checks, so they digest exactly like the same files in a tar.
"""

from __future__ import annotations

import gzip
import hashlib
import io
import os
import re
import stat
import tarfile
import unicodedata
import zipfile
import zlib
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import BinaryIO

LICENSE_FILE_RE = re.compile(r"^(LICENSE|LICENCE|COPYING|NOTICE)([._-].*)?$", re.IGNORECASE)

# Format identifiers, kept from before the rename to Cairnly: they are hashed
# into every published digest, so changing them changes every digest.
_CONTENT_HEADER = b"zod-skill-content-v1\n"
_LICENSE_HEADER = b"zod-skill-license-v1\n"
_SKILL_MD = "SKILL.md"


class SkillArchiveError(ValueError):
    """The archive can't be accepted as a skill. ``code`` is stable for callers."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class SkillArchiveLimits:
    """Hard limits applied while streaming an archive."""

    # Everything read from the tar, including entries outside the skill
    # folder -- upstream archives contain the whole repository.
    max_total_uncompressed_bytes: int = 512 * 1024 * 1024
    max_compression_ratio: int = 200
    max_skill_bytes: int = 20 * 1024 * 1024
    max_file_bytes: int = 5 * 1024 * 1024
    max_files: int = 1000
    max_depth: int = 12
    max_path_length: int = 240
    # Entries find_skill_folders will walk through (names only, whole repo).
    max_scan_entries: int = 200_000


@dataclass(frozen=True)
class SkillFile:
    path: str
    data: bytes
    executable: bool = False

    @property
    def sha256(self) -> str:
        return hashlib.sha256(self.data).hexdigest()

    @property
    def size(self) -> int:
        return len(self.data)


@dataclass(frozen=True)
class SkillArchiveContents:
    files: tuple[SkillFile, ...]
    # License-named regular files at the archive root (repository root for
    # upstream archives). Empty when the skill folder is the archive root.
    root_license_files: tuple[SkillFile, ...] = field(default_factory=tuple)


# Device names Windows reserves in any folder, with or without an extension.
_WINDOWS_RESERVED = frozenset(
    {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
)


def _portable(part: str) -> bool:
    """A name every OS stores as given: Windows drops a trailing dot or space,
    treats ':' as a stream separator and reserves device names, so two archive
    entries could land in one file and the installed bytes differ from the digest."""
    return not (
        ":" in part
        or part.endswith((".", " "))
        or part.split(".", 1)[0].lower() in _WINDOWS_RESERVED
    )


def _clean_parts(name: str, *, strip_root: bool = False) -> list[str]:
    """The entry's path parts, with the archive's wrapper folder dropped when
    ``strip_root``. Only the kept parts must be portable: GitHub names the
    wrapper after the repo (e.g. ``aux.nvim-<sha>``), and it is never written."""
    if name.startswith("/") or "\\" in name or "\x00" in name:
        raise SkillArchiveError("unsafe_path", f"Unsafe path in archive: {name!r}")
    parts = [part for part in name.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        raise SkillArchiveError("unsafe_path", f"Unsafe path in archive: {name!r}")
    if strip_root:
        parts = parts[1:]
    bad = next((part for part in parts if not _portable(part)), None)
    if bad is not None:
        raise SkillArchiveError(
            "unsafe_path",
            f"{name!r} can't be installed on Windows ({bad!r} is a reserved name, contains ':' or ends with '.' or ' ')",
        )
    return parts


def _normalize_source_path(source_path: str) -> list[str]:
    return [part for part in source_path.strip("/").split("/") if part not in ("", ".")]


def read_skill_archive(
    fileobj: BinaryIO,
    *,
    source_path: str = "",
    strip_root: bool = False,
    compressed_size: int | None = None,
    limits: SkillArchiveLimits | None = None,
) -> SkillArchiveContents:
    """Stream a (possibly gzipped) tar and return the validated skill files.

    Only entries under ``source_path`` are kept; everything else is read past
    without being stored. ``strip_root`` drops the single top-level folder
    GitHub and GitLab wrap repository archives in.
    """
    result = read_skill_archives(
        fileobj, source_paths=[source_path], strip_root=strip_root, compressed_size=compressed_size, limits=limits
    )[source_path]
    if isinstance(result, SkillArchiveError):
        raise result
    return result


class _FolderReader:
    """One skill folder's files while the archive streams past.

    A problem with this folder is recorded as its error and stops collecting
    for it; other folders read from the same pass are unaffected.
    """

    def __init__(self, source_path: str, limits: SkillArchiveLimits) -> None:
        self.prefix = _normalize_source_path(source_path)
        self.limits = limits
        self.files: list[SkillFile] = []
        self.seen: set[str] = set()
        self.skill_bytes = 0
        self.error: SkillArchiveError | None = None

    def _fail(self, code: str, message: str) -> None:
        self.error = SkillArchiveError(code, message)

    def owns_loose_name(self, name: str, *, strip_root: bool) -> bool:
        """For a name _clean_parts refused: is it inside this folder?"""
        loose = [part for part in name.replace("\\", "/").split("/") if part not in ("", ".")]
        if strip_root:
            loose = loose[1:]
        return loose[: len(self.prefix)] == self.prefix

    def relative(self, member: tarfile.TarInfo, parts: list[str]) -> list[str] | None:
        """The member's path inside this folder, or None to skip it here."""
        if self.error is not None or parts[: len(self.prefix)] != self.prefix:
            return None
        relative = parts[len(self.prefix):]
        if not relative or ".git" in relative or member.isdir():
            return None
        if not member.isreg():
            self._fail("unsupported_entry", f"Only regular files are allowed; {'/'.join(relative)!r} is not one")
            return None
        rel_path = "/".join(relative)
        limits = self.limits
        if len(relative) > limits.max_depth:
            self._fail("too_deep", f"Path is nested too deeply: {rel_path!r}")
        elif len(rel_path) > limits.max_path_length:
            self._fail("path_too_long", f"Path is too long: {rel_path[:60]!r}…")
        elif member.size > limits.max_file_bytes:
            self._fail("file_too_large", f"File is too large: {rel_path!r}")
        elif self.skill_bytes + member.size > limits.max_skill_bytes:
            self._fail("skill_too_large", "Skill is larger than the allowed size")
        elif len(self.files) + 1 > limits.max_files:
            self._fail("too_many_files", "Skill has too many files")
        else:
            key = unicodedata.normalize("NFC", rel_path).casefold()
            if key in self.seen:
                self._fail("path_collision", f"Two files differ only by letter case or Unicode form: {rel_path!r}")
            else:
                self.seen.add(key)
                self.skill_bytes += member.size
                return relative
        return None

    def result(self, root_licenses: tuple[SkillFile, ...]) -> SkillArchiveContents | SkillArchiveError:
        if self.error is not None:
            return self.error
        if not any(item.path == _SKILL_MD for item in self.files):
            return SkillArchiveError("missing_skill_md", "The skill folder has no SKILL.md")
        files = sorted(self.files, key=lambda item: item.path.encode("utf-8"))
        return SkillArchiveContents(files=tuple(files), root_license_files=root_licenses if self.prefix else ())


def read_skill_archives(
    fileobj: BinaryIO,
    *,
    source_paths: Iterable[str],
    strip_root: bool = False,
    compressed_size: int | None = None,
    limits: SkillArchiveLimits | None = None,
) -> dict[str, SkillArchiveContents | SkillArchiveError]:
    """Read several skill folders from one archive in a single pass.

    Each folder gets exactly the checks ``read_skill_archive`` applies, and its
    own result: its files, or the ``SkillArchiveError`` that refused it. A
    problem with the archive as a whole (unreadable, too large, compression
    ratio) still raises, since no folder can be trusted then.
    """
    limits = limits or SkillArchiveLimits()
    readers = {path: _FolderReader(path, limits) for path in dict.fromkeys(source_paths)}
    wants_root_licenses = any(reader.prefix for reader in readers.values())
    root_licenses: list[SkillFile] = []
    total_uncompressed = 0

    try:
        archive = tarfile.open(fileobj=fileobj, mode="r|*")
    except tarfile.TarError as exc:
        raise SkillArchiveError("invalid_archive", f"Not a readable tar archive: {exc}") from exc

    with archive:
        try:
            for member in archive:
                total_uncompressed += max(member.size, 0)
                if total_uncompressed > limits.max_total_uncompressed_bytes:
                    raise SkillArchiveError("archive_too_large", "Archive expands beyond the allowed size")
                if (
                    compressed_size
                    and total_uncompressed > 10 * 1024 * 1024
                    and total_uncompressed / max(compressed_size, 1) > limits.max_compression_ratio
                ):
                    raise SkillArchiveError("compression_ratio", "Archive compression ratio is too high")

                try:
                    parts = _clean_parts(member.name, strip_root=strip_root)
                except SkillArchiveError as exc:
                    # An odd name elsewhere in the repo must not block a skill;
                    # one under a skill folder (or the whole archive, when the
                    # skill is the archive root) refuses that skill.
                    for reader in readers.values():
                        if reader.error is None and (
                            not reader.prefix or reader.owns_loose_name(member.name, strip_root=strip_root)
                        ):
                            reader.error = exc
                    continue
                if not parts:
                    continue

                takers: list[tuple[_FolderReader, list[str]]] = []
                is_root_license = len(parts) == 1 and member.isreg() and bool(LICENSE_FILE_RE.match(parts[0]))
                for reader in readers.values():
                    if is_root_license and reader.prefix:
                        continue  # collected once below as a root license
                    relative = reader.relative(member, parts)
                    if relative is not None:
                        takers.append((reader, relative))
                if is_root_license and wants_root_licenses and member.size <= limits.max_file_bytes:
                    root_licenses.append(_read_member(archive, member, parts[0]))
                    data, executable = root_licenses[-1].data, root_licenses[-1].executable
                elif takers:
                    first = _read_member(archive, member, "/".join(takers[0][1]))
                    data, executable = first.data, first.executable
                else:
                    continue
                for reader, relative in takers:
                    reader.files.append(SkillFile(path="/".join(relative), data=data, executable=executable))
        except (tarfile.TarError, EOFError, OSError, gzip.BadGzipFile) as exc:
            raise SkillArchiveError("invalid_archive", f"Archive could not be read: {exc}") from exc

    root_licenses.sort(key=lambda item: item.path.encode("utf-8"))
    return {path: reader.result(tuple(root_licenses)) for path, reader in readers.items()}


def skill_folders_in(paths: Iterable[str], *, base_path: str = "", max_depth: int = 6) -> list[str]:
    """Folders that directly hold a SKILL.md, given every file path in a
    repository (relative to its root), by the rules ``find_skill_folders``
    applies to an archive. For listings that come without the files, such as
    a git tree."""
    base = _normalize_source_path(base_path)
    folders: set[str] = set()
    for path in paths:
        try:
            parts = _clean_parts(path)
        except SkillArchiveError:
            continue
        if not parts or parts[-1] != _SKILL_MD or ".git" in parts:
            continue
        folder = parts[:-1]
        if folder[: len(base)] != base or len(folder) > max_depth:
            continue
        folders.add("/".join(folder))

    # A SKILL.md inside another skill's folder (a template, an example) is part
    # of that skill, not a skill of its own.
    def _inside_another(path: str) -> bool:
        return any(
            other != path and (other == "" or path.startswith(other + "/")) for other in folders
        )

    return sorted(path for path in folders if not _inside_another(path))


def find_skill_folders(
    fileobj: BinaryIO,
    *,
    strip_root: bool = False,
    base_path: str = "",
    max_depth: int = 6,
    compressed_size: int | None = None,
    limits: SkillArchiveLimits | None = None,
) -> list[str]:
    """Folders (relative to the archive root) that directly hold a SKILL.md.

    Only names are read, but streaming a tar still expands every byte, so the
    same size and compression-ratio limits as ``read_skill_archive`` apply,
    plus a cap on entries. Each folder is then read and validated on its own
    with ``read_skill_archive``.
    """
    limits = limits or SkillArchiveLimits()
    paths: list[str] = []
    total_uncompressed = 0
    try:
        with tarfile.open(fileobj=fileobj, mode="r|*") as archive:
            for index, member in enumerate(archive):
                if index >= limits.max_scan_entries:
                    raise SkillArchiveError("too_many_files", "Archive has too many entries to scan")
                total_uncompressed += max(member.size, 0)
                if total_uncompressed > limits.max_total_uncompressed_bytes:
                    raise SkillArchiveError("archive_too_large", "Archive expands beyond the allowed size")
                if (
                    compressed_size
                    and total_uncompressed > 10 * 1024 * 1024
                    and total_uncompressed / max(compressed_size, 1) > limits.max_compression_ratio
                ):
                    raise SkillArchiveError("compression_ratio", "Archive compression ratio is too high")
                if not member.isreg():
                    continue
                try:
                    parts = _clean_parts(member.name, strip_root=strip_root)
                except SkillArchiveError:
                    continue
                if parts and parts[-1] == _SKILL_MD:
                    paths.append("/".join(parts))
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise SkillArchiveError("invalid_archive", f"Archive could not be read: {exc}") from exc
    return skill_folders_in(paths, base_path=base_path, max_depth=max_depth)


# Finder adds these to every zip it makes; they are never part of a skill.
_ZIP_JUNK_FOLDERS = frozenset({"__MACOSX"})
_ZIP_JUNK_FILES = frozenset({".DS_Store"})
# License files next to an uploaded skill's folder: a few small files at most.
_ZIP_MAX_ROOT_LICENSES = 10
_ZIP_MAX_ROOT_LICENSE_BYTES = 1024 * 1024


def _zip_member(info: zipfile.ZipInfo) -> tarfile.TarInfo:
    """A zip entry described as a tar member, so _FolderReader applies the
    same checks to it. Unix modes come from the upper bits of external_attr."""
    mode = (info.external_attr >> 16) & 0xFFFF
    member = tarfile.TarInfo(info.filename)
    member.size = info.file_size
    member.mode = mode & 0o7777
    if info.is_dir():
        member.type = tarfile.DIRTYPE
    elif stat.S_ISLNK(mode):
        member.type = tarfile.SYMTYPE
    elif stat.S_IFMT(mode) and not stat.S_ISREG(mode):
        member.type = tarfile.FIFOTYPE  # a device, socket or pipe: refused like in a tar
    else:
        member.type = tarfile.REGTYPE
    return member


def _read_zip_member(archive: zipfile.ZipFile, info: zipfile.ZipInfo, path: str) -> SkillFile:
    if info.flag_bits & 0x1:
        raise SkillArchiveError("invalid_archive", f"Encrypted zip entries can't be read: {path!r}")
    try:
        with archive.open(info) as handle:
            # zipfile stops at the declared size; one byte more shows a lie.
            data = handle.read(info.file_size + 1)
    except (zipfile.BadZipFile, NotImplementedError, RuntimeError, OSError, EOFError, zlib.error) as exc:
        raise SkillArchiveError("invalid_archive", f"Zip entry {path!r} could not be read: {exc}") from exc
    if len(data) != info.file_size:
        raise SkillArchiveError("invalid_archive", f"Truncated entry: {path!r}")
    return SkillFile(path=path, data=data, executable=bool(_zip_member(info).mode & 0o111))


def read_skill_zip(
    fileobj: BinaryIO,
    *,
    compressed_size: int | None = None,
    limits: SkillArchiveLimits | None = None,
) -> tuple[str, SkillArchiveContents]:
    """A skill uploaded as a .zip: its SKILL.md at the zip's root or in its one
    top-level folder. Returns that folder ("" for the root) and the files,
    each checked exactly as ``read_skill_archive`` checks a tar's (the same
    limits, regular files only, portable and unique paths). Finder's
    ``__MACOSX/`` and ``.DS_Store`` entries are left out; license files next
    to the folder count as root licenses, as in a repository."""
    limits = limits or SkillArchiveLimits()
    try:
        archive = zipfile.ZipFile(fileobj)
    except (zipfile.BadZipFile, OSError, EOFError, ValueError) as exc:
        raise SkillArchiveError("invalid_archive", "Not a readable zip file") from exc
    with archive:
        infos = archive.infolist()
        for info in infos:
            # Windows PowerShell 5.1's Compress-Archive writes "\" separators,
            # which the zip format doesn't allow: read them as "/". The path
            # checks below then apply to the normalised name ("..\x" is
            # "../x" and refused). Reads find the entry by its stored name.
            info.filename = info.filename.replace("\\", "/")
        if len(infos) > limits.max_scan_entries:
            raise SkillArchiveError("too_many_files", "Archive has too many entries to scan")
        # Sizes as the zip declares them; reads never return more (see above).
        total_uncompressed = sum(max(info.file_size, 0) for info in infos)
        if total_uncompressed > limits.max_total_uncompressed_bytes:
            raise SkillArchiveError("archive_too_large", "Archive expands beyond the allowed size")
        if (
            compressed_size
            and total_uncompressed > 10 * 1024 * 1024
            and total_uncompressed / max(compressed_size, 1) > limits.max_compression_ratio
        ):
            raise SkillArchiveError("compression_ratio", "Archive compression ratio is too high")

        entries = []
        for info in infos:
            parts = [part for part in info.filename.split("/") if part not in ("", ".")]
            if parts and (parts[0] in _ZIP_JUNK_FOLDERS or parts[-1] in _ZIP_JUNK_FILES):
                continue
            entries.append(info)
        folders = skill_folders_in((info.filename for info in entries if not info.is_dir()), max_depth=1)
        if not folders:
            raise SkillArchiveError(
                "missing_skill_md", "Put SKILL.md at the zip's root or in one top-level folder"
            )
        if len(folders) > 1:
            raise SkillArchiveError(
                "invalid_archive", f"This zip holds several skills ({', '.join(folders[:5])}); submit one at a time"
            )
        folder = folders[0]
        reader = _FolderReader(folder, limits)
        root_licenses: list[SkillFile] = []
        root_seen: set[str] = set()
        root_bytes = 0
        for info in entries:
            try:
                parts = _clean_parts(info.filename)
            except SkillArchiveError as exc:
                in_folder = not reader.prefix or reader.owns_loose_name(info.filename, strip_root=False)
                if reader.error is None and in_folder:
                    reader.error = exc
                continue
            if not parts:
                continue
            member = _zip_member(info)
            if reader.prefix and len(parts) == 1 and member.isreg() and LICENSE_FILE_RE.match(parts[0]):
                # Checked on the declared size before a byte is read: a zip
                # can't smuggle a skill's worth of "licenses" past the limits.
                key = unicodedata.normalize("NFC", parts[0]).casefold()
                if key in root_seen:
                    raise SkillArchiveError(
                        "path_collision", f"Two license files differ only by letter case or Unicode form: {parts[0]!r}"
                    )
                root_seen.add(key)
                root_bytes += member.size
                if len(root_seen) > _ZIP_MAX_ROOT_LICENSES:
                    raise SkillArchiveError("too_many_files", "The zip has too many license files next to the skill")
                if root_bytes > _ZIP_MAX_ROOT_LICENSE_BYTES:
                    raise SkillArchiveError("file_too_large", "The license files next to the skill are too large")
                if reader.skill_bytes + root_bytes > limits.max_skill_bytes:
                    raise SkillArchiveError("skill_too_large", "Skill is larger than the allowed size")
                root_licenses.append(_read_zip_member(archive, info, parts[0]))
                continue
            relative = reader.relative(member, parts)
            if relative is not None:
                item = _read_zip_member(archive, info, "/".join(relative))
                reader.files.append(item)
    if reader.error is None and reader.skill_bytes + root_bytes > limits.max_skill_bytes:
        raise SkillArchiveError("skill_too_large", "Skill is larger than the allowed size")
    root_licenses.sort(key=lambda item: item.path.encode("utf-8"))
    result = reader.result(tuple(root_licenses))
    if isinstance(result, SkillArchiveError):
        raise result
    return folder, result


def _read_member(archive: tarfile.TarFile, member: tarfile.TarInfo, path: str) -> SkillFile:
    extracted = archive.extractfile(member)
    data = extracted.read() if extracted is not None else b""
    if len(data) != member.size:
        raise SkillArchiveError("invalid_archive", f"Truncated entry: {path!r}")
    return SkillFile(path=path, data=data, executable=bool(member.mode & 0o111))


def _digest(header: bytes, files: Iterable[SkillFile]) -> str:
    digest = hashlib.sha256(header)
    for item in sorted(files, key=lambda f: f.path.encode("utf-8")):
        digest.update(item.path.encode("utf-8"))
        digest.update(b"\x00")
        digest.update(item.sha256.encode("ascii"))
        digest.update(b"x" if item.executable else b"-")
        digest.update(b"\n")
    return "sha256:" + digest.hexdigest()


def content_digest(files: Iterable[SkillFile]) -> str:
    return _digest(_CONTENT_HEADER, files)


def license_digest(files: Iterable[SkillFile]) -> str:
    return _digest(_LICENSE_HEADER, files)


def select_license_files(contents: SkillArchiveContents) -> tuple[SkillFile, ...]:
    """License files for a skill: its own top-level ones, else the repository root's."""
    own = tuple(
        item for item in contents.files if "/" not in item.path and LICENSE_FILE_RE.match(item.path)
    )
    return own or contents.root_license_files


def pack_skill_archive(files: Sequence[SkillFile]) -> bytes:
    """Our copy of a skill: the deterministic .tar.gz described in the module
    docstring. ``files`` are already validated (e.g. from ``read_skill_archive``).

    The Marketplace packs once, at approval, and stores the result's sha256;
    runtimes only compare downloaded bytes with that sha256 and never re-pack,
    so they don't depend on reproducing these bytes (the deflate stream can
    differ between zlib builds)."""
    ordered = sorted(files, key=lambda item: item.path.encode("utf-8"))
    if len({item.path for item in ordered}) != len(ordered):
        raise SkillArchiveError("path_collision", "The same path appears twice")
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for item in ordered:
            # Stored exactly as given: no "./", empty or ".." parts to tidy away.
            if _clean_parts(item.path) != item.path.split("/"):
                raise SkillArchiveError("unsafe_path", f"Unsafe path for an archive: {item.path!r}")
            info = tarfile.TarInfo(item.path)
            info.size = item.size
            info.mtime = 0
            info.mode = 0o755 if item.executable else 0o644
            info.uid = info.gid = 0
            info.uname = info.gname = ""
            info.type = tarfile.REGTYPE
            tar.addfile(info, io.BytesIO(item.data))
    packed = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=packed, mtime=0) as gz:
        gz.write(raw.getvalue())
    return packed.getvalue()


def extract_to_directory(files: Iterable[SkillFile], destination: Path) -> None:
    """Write already-validated files under ``destination`` (which must exist)."""
    root = destination.resolve()
    for item in files:
        target = (root / PurePosixPath(item.path)).resolve()
        if target != root and root not in target.parents:
            raise SkillArchiveError("unsafe_path", f"Path escapes the destination: {item.path!r}")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(item.data)
        os.chmod(target, 0o755 if item.executable else 0o644)
