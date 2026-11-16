"""Exercise Windows handle validation at the OS boundary on every test host.

These injected Win32 replies cover policy and cleanup; native filesystem
behavior is covered separately when the confined-reader tests run on Windows.
"""

from __future__ import annotations

import ctypes
import errno
import os
import sys
from types import SimpleNamespace

import pytest
from local_runtime.persistence.files.confined_read import (
    UnsafeReadError,
    _open_windows_file,
    _windows_path_key,
)


@pytest.mark.parametrize("actual,expected", [
    (r"\\?\C:\Users\Owner\segment-000.jsonl", r"c:\users\owner\segment-000.jsonl"),
    (r"\\?\UNC\Server\Share\Chat\pending_interaction.json", r"\\server\share\chat\pending_interaction.json"),
    (r"C:\Users\Owner\.\Chat\segment-000.jsonl", r"c:\users\owner\chat\segment-000.jsonl"),
    (r"\\?\C:\Users\使用者\Chat\segment-000.jsonl", r"c:\users\使用者\chat\segment-000.jsonl"),
])
def test_windows_final_path_forms_normalize_to_canonical_location(actual, expected):
    assert _windows_path_key(actual) == expected


@pytest.mark.parametrize("reply", ["owned", "foreign", "size-error", "path-error", "missing-handle", "growing-path"])
def test_windows_open_fails_closed_and_closes_handle_when_validation_fails(tmp_path, monkeypatch, reply):
    owned = tmp_path / "segment-000.jsonl"
    owned.write_bytes(b"owned history")
    target = tmp_path / "foreign.jsonl" if reply == "foreign" else owned
    final_name = "\\\\?\\" + str(target)
    descriptors = []

    class FinalPathApi:
        def __call__(self, handle, buffer, size, flags):
            if buffer is None:
                return 0 if reply in {"size-error", "missing-handle"} else len(final_name) + 1
            if reply == "path-error":
                return 0
            if reply == "growing-path":
                return size + 1
            buffer.value = final_name
            return len(final_name)

    def os_handle(descriptor):
        # A real file descriptor is used throughout, including cleanup.
        os.fstat(descriptor)
        descriptors.append(descriptor)
        return descriptor

    kernel = SimpleNamespace(GetFinalPathNameByHandleW=FinalPathApi())
    monkeypatch.setattr(ctypes, "WinDLL", lambda *args, **kwargs: kernel, raising=False)
    monkeypatch.setattr(ctypes, "get_last_error", lambda: 2 if reply == "missing-handle" else 5, raising=False)
    monkeypatch.setattr(ctypes, "WinError", lambda code: OSError(code, "Win32 access denied"), raising=False)
    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace(get_osfhandle=os_handle))

    if reply == "owned":
        with os.fdopen(_open_windows_file(owned), "rb") as handle:
            assert handle.read() == b"owned history"
    else:
        with pytest.raises(UnsafeReadError):
            _open_windows_file(owned)
    assert descriptors
    for descriptor in descriptors:
        with pytest.raises(OSError) as error:
            os.fstat(descriptor)
        assert error.value.errno == errno.EBADF
