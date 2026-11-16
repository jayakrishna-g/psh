"""Clock-independent macOS process evidence from public libproc/sysctl APIs."""

from __future__ import annotations

import ctypes
from functools import lru_cache
from uuid import UUID


class _ProcBsdInfo(ctypes.Structure):
    # sys/proc_info.h: struct proc_bsdinfo (PROC_PIDTBSDINFO).
    _fields_ = [
        *[(name, ctypes.c_uint32) for name in (
            "flags", "status", "xstatus", "pid", "ppid", "uid", "gid",
            "ruid", "rgid", "svuid", "svgid", "reserved",
        )],
        ("comm", ctypes.c_char * 16),
        ("name", ctypes.c_char * 32),
        *[(name, ctypes.c_uint32) for name in (
            "nfiles", "pgid", "pjobc", "tdev", "tpgid",
        )],
        ("nice", ctypes.c_int32),
        ("start_seconds", ctypes.c_uint64),
        ("start_microseconds", ctypes.c_uint64),
    ]


@lru_cache(maxsize=1)
def _libproc() -> ctypes.CDLL:
    lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
    lib.proc_pidinfo.restype = ctypes.c_int
    return lib


@lru_cache(maxsize=1)
def boot_session() -> str:
    # Cache only successful reads: boot UUID is constant for this process's life.
    lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
    lib.sysctlbyname.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t),
                                ctypes.c_void_p, ctypes.c_size_t]
    lib.sysctlbyname.restype = ctypes.c_int
    value = ctypes.create_string_buffer(128)
    size = ctypes.c_size_t(len(value))
    if lib.sysctlbyname(b"kern.bootsessionuuid", value, ctypes.byref(size), None, 0) != 0:
        raise OSError(ctypes.get_errno(), "Cannot read boot session")
    return str(UUID(value.value.decode("ascii")))


def process_birth(pid: int) -> tuple[int, int] | None:
    """Kernel birth timestamp, without psutil's observer-dependent clock adjustment."""
    try:
        info = _ProcBsdInfo()
        size = ctypes.sizeof(info)
        if _libproc().proc_pidinfo(pid, 3, 0, ctypes.byref(info), size) != size:
            return None
        if info.pid != pid or info.start_seconds <= 0 or info.start_microseconds >= 1_000_000:
            return None
        return info.start_seconds, info.start_microseconds
    except (OSError, AttributeError):
        return None


def process_marker(pid: int) -> str | None:
    birth = process_birth(pid)
    if birth is None:
        return None
    try:
        return f"darwin:{boot_session()}:{birth[0]}:{birth[1]}"
    except (OSError, AttributeError, ValueError, UnicodeError):
        return None
