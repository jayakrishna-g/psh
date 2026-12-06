"""Native binaries the runtime ships as wheel scripts (shfmt, rg).

shfmt-py and cairnly-ripgrep install their binary as a wheel script, so it lands
next to the interpreter: ``bin/`` in a POSIX venv, ``Scripts/`` in a Windows
venv. The packaged (PyApp) runtime on Windows keeps it in a ``Scripts/`` dir
*below* ``python.exe``. That directory is not always on ``PATH`` (a runtime
started as ``.venv/bin/python``, or as a packaged build), so callers fall
back to these lookups after ``shutil.which``.
"""

from __future__ import annotations

import shutil
import sys
import tempfile
from collections.abc import Sequence
from contextlib import suppress
from pathlib import Path


def script_names(name: str, os_name: str) -> tuple[str, ...]:
    """File names a wheel script called ``name`` may have on ``os_name``.

    Windows binaries are ``<name>.exe``; probing only the bare name misses
    them (``shutil.which`` does not help while their dir is off ``PATH``).
    """
    return (f"{name}.exe", name) if os_name == "nt" else (name,)


def bundled_script(names: Sequence[str]) -> Path | None:
    """The first of ``names`` installed next to the running interpreter."""
    bin_dir = Path(sys.executable).parent
    for directory in (bin_dir, bin_dir / "Scripts"):
        for name in names:
            candidate = directory / name
            if candidate.is_file():
                return candidate
    return None


def publish_bundled_script(names: Sequence[str], directory: Path) -> Path | None:
    """Expose one wheel binary without publishing the runtime interpreter's PATH.

    Copy atomically, refreshing on wheel upgrades. A failed publication leaves
    shell execution available with the user's original tools.
    """
    temporary: Path | None = None
    try:
        source = bundled_script(names)
        if source is None:
            return None
        target = directory / source.name
        before = source.stat()
        if target.is_file() and not target.is_symlink():
            current = target.stat()
            if (current.st_size, current.st_mtime_ns, current.st_mode & 0o777) == (
                before.st_size, before.st_mtime_ns, before.st_mode & 0o777
            ):
                return directory
        directory.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(prefix=f".{source.name}-", dir=directory, delete=False) as handle:
            temporary = Path(handle.name)
        shutil.copy2(source, temporary)
        temporary.replace(target)
        return directory
    except OSError:
        return None
    finally:
        if temporary is not None:
            with suppress(OSError):
                temporary.unlink(missing_ok=True)
