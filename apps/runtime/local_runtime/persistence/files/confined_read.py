"""Read regular files beneath a trusted root without following swapped links.

The small path interface also lets existing JSONL/transcript readers consume
the checked descriptor, rather than checking a name and reopening it later.
"""

from __future__ import annotations

import io
import os
import stat
from dataclasses import dataclass
from pathlib import Path, PurePath
from typing import BinaryIO, Literal, Protocol


class ReadableFile(Protocol):
    """The read interface shared by ordinary Paths and confined sources."""

    @property
    def name(self) -> str: ...

    def stat(self) -> os.stat_result: ...

    def open(self, mode: Literal["rb"]) -> BinaryIO: ...


class UnsafeReadError(ValueError):
    """The opened source cannot be confined to its canonical location.

    Deliberately not OSError: transcript readers may skip missing/unreadable
    files, but an authority failure must abort the entire result.
    """


@dataclass(frozen=True)
class ConfinedFile:
    """A lazy, read-only source; never holds descriptors between reads."""

    root: Path
    relative: PurePath

    def __post_init__(self) -> None:
        # Validate as given and in the host's own path flavor: a POSIX path
        # holding backslashes reads as rooted, or as several parts, on Windows.
        relative = PurePath(str(self.relative))
        if any(path.anchor or not path.parts or ".." in path.parts for path in (self.relative, relative)):
            raise UnsafeReadError("Expected a file beneath the storage root")
        object.__setattr__(self, "relative", relative)
        object.__setattr__(self, "root", self.root.resolve())

    @property
    def name(self) -> str:
        return self.relative.name

    def open(self, mode: str = "rb") -> BinaryIO:
        if mode != "rb":
            raise ValueError("Confined files support only binary reads")
        descriptor: int | None = None
        try:
            if os.name == "nt":
                descriptor = _open_windows_file(self.root / self.relative)
            else:
                descriptor = self._open_relative()
            if not stat.S_ISREG(os.fstat(descriptor).st_mode):
                raise UnsafeReadError("Expected a regular file")
            handle = os.fdopen(descriptor, "rb")
            descriptor = None  # ownership transferred to the returned handle
            return handle
        except FileNotFoundError:
            raise
        except OSError as error:
            raise UnsafeReadError("Cannot safely open the canonical file") from error
        finally:
            if descriptor is not None:
                os.close(descriptor)

    def _open_relative(self) -> int:
        # Pin every ancestor beneath the trusted root. A leaf-only nofollow
        # open would still follow a swapped workspace or chat directory.
        directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        parent = os.open(self.root, directory_flags)
        try:
            for component in self.relative.parts[:-1]:
                child = os.open(component, directory_flags, dir_fd=parent)
                os.close(parent)
                parent = child
            before = os.stat(self.name, dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISREG(before.st_mode):
                raise UnsafeReadError("Expected a regular file, not a link")
            descriptor = os.open(self.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            try:
                if not os.path.samestat(before, os.fstat(descriptor)):
                    raise UnsafeReadError("File changed while opening it")
            except BaseException:
                os.close(descriptor)
                raise
            return descriptor
        finally:
            os.close(parent)

    def stat(self) -> os.stat_result:
        with self.open() as handle:
            return os.fstat(handle.fileno())

    def read_text(self) -> str:
        # Match Path.read_text's default encoding, including Windows locales.
        with io.TextIOWrapper(self.open()) as handle:
            return handle.read()


def _windows_path_key(path: str) -> str:
    import ntpath

    if path.startswith("\\\\?\\UNC\\"):
        path = "\\\\" + path[8:]
    elif path.startswith("\\\\?\\"):
        path = path[4:]
    return ntpath.normcase(ntpath.normpath(path))


def _open_windows_file(expected: Path) -> int:
    # Windows lacks openat/O_NOFOLLOW. Check the actual handle's resolved
    # target, even if a link was removed during open(). Keep handle ownership
    # here until validation succeeds; errors must never leak descriptors.
    descriptor = os.open(expected, os.O_RDONLY | getattr(os, "O_BINARY", 0))
    try:
        try:
            actual = _windows_final_path(descriptor)
        except OSError as error:
            # Even ERROR_FILE_NOT_FOUND here is a validation failure for an
            # already opened handle, not an absent optional history file.
            raise UnsafeReadError("Cannot validate the opened file's location") from error
        if actual != _windows_path_key(str(expected)):
            raise UnsafeReadError("Opened file is outside its canonical location")
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def _windows_final_path(descriptor: int) -> str:
    """Resolve the opened handle, not a pathname that can be swapped back."""
    import ctypes
    import msvcrt
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    final_path = kernel.GetFinalPathNameByHandleW
    final_path.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
    final_path.restype = wintypes.DWORD
    handle = msvcrt.get_osfhandle(descriptor)
    size = final_path(handle, None, 0, 0)
    if not size:
        raise ctypes.WinError(ctypes.get_last_error())
    buffer = ctypes.create_unicode_buffer(size)
    written = final_path(handle, buffer, size, 0)
    if not written:
        raise ctypes.WinError(ctypes.get_last_error())
    if written >= size:
        raise UnsafeReadError("Opened file changed location during validation")
    return _windows_path_key(buffer.value)
