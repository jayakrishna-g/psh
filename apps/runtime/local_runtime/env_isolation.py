"""Runtime interpreter-isolation self-check.

The PyApp runtime image is built with ``PYAPP_FULL_ISOLATION``, which is a full
distribution COPY — not a venv — so CPython leaves ``ENABLE_USER_SITE`` at
``True`` and the per-user site-packages directory (Windows
``%APPDATA%\\Python\\...``, POSIX ``~/.local/lib/pythonX.Y/site-packages``) is on
``sys.path`` ahead of the bundle's own site-packages unless the interpreter runs
isolated. A package the user installed for an unrelated project then shadows the
bundle's pinned copy. The production failure looked like::

    ImportError: cannot import name 'AsyncAnthropicBedrockMantle' from 'anthropic'
      (...\\AppData\\Roaming\\Python\\Python312\\site-packages\\anthropic\\__init__.py)

PyApp 0.29.0 already runs the process it launches with ``-I``
(``PYAPP__PYTHON_ISOLATION_FLAG``). The gap was the runtime's own re-exec and
detached spawns, which invoked ``sys.executable`` directly; they now pass the same
flag (``cli._runtime_interpreter_argv``). This module *reports* that: it makes a
regression visible in the logs and names the shadowing copy when an import fails.

The reverse direction matters too. PyApp prepends the image's interpreter
directory (plus ``Scripts`` on Windows) to ``PATH`` for the process it launches,
so without ``user_path`` a bare ``python``/``pip`` in an agent shell or MCP stdio
server would run the runtime's own interpreter — and ``pip install`` would write
into the runtime's site-packages.
"""

from __future__ import annotations

import importlib.util
import os
import site
import sys
from typing import Any, overload

# Indirection so tests can classify Windows paths on a POSIX host (ntpath).
_path = os.path


def is_packaged_runtime() -> bool:
    """Whether this interpreter is the shipped PyApp image (PyApp sets ``PYAPP``)."""
    return bool(os.environ.get("PYAPP"))


def runtime_bin_dirs() -> tuple[str, ...]:
    """Directories PyApp prepends to ``PATH`` for the image's interpreter."""
    bin_dir = _path.dirname(sys.executable)
    if sys.platform == "win32":
        return (bin_dir, _path.join(bin_dir, "Scripts"))
    return (bin_dir,)


@overload
def user_path(path: str, *, bin_dirs: tuple[str, ...] | None = None) -> str: ...
@overload
def user_path(path: None = None, *, bin_dirs: tuple[str, ...] | None = None) -> str | None: ...
def user_path(path: str | None = None, *, bin_dirs: tuple[str, ...] | None = None) -> str | None:
    """``PATH`` as the user has it: without the runtime interpreter's directories.

    A no-op outside the packaged image. Every other entry keeps its order.
    """
    value = os.environ.get("PATH") if path is None else path
    if value is None or not is_packaged_runtime():
        return value
    dropped = {_path.normcase(_path.normpath(d)) for d in (bin_dirs or runtime_bin_dirs())}
    return _path.pathsep.join(
        entry
        for entry in value.split(_path.pathsep)
        if entry and _path.normcase(_path.normpath(entry)) not in dropped
    )


def isolation_report() -> dict[str, Any]:
    """Structured view of whether this interpreter is isolated from user state."""
    return {
        "isolated": bool(sys.flags.isolated),
        "no_user_site": bool(sys.flags.no_user_site),
        "user_site_enabled": bool(site.ENABLE_USER_SITE),
        "user_site": site.getusersitepackages(),
    }


def _is_within(path: str, root: str) -> bool:
    try:
        return _path.commonpath([_path.normcase(path), _path.normcase(root)]) == _path.normcase(root)
    except ValueError:  # different drives on Windows
        return False


def _import_origin(exc: ImportError) -> str | None:
    """File the failing import resolved to, if it resolved at all."""
    if exc.path:
        return exc.path
    if not exc.name:
        return None
    try:
        # find_spec imports parent packages, whose own code can raise anything.
        spec = importlib.util.find_spec(exc.name)
    except Exception:  # a diagnostic must not out-raise the error it explains
        return None
    return spec.origin if spec is not None else None


def _exception_chain(exc: BaseException) -> list[BaseException]:
    chain: list[BaseException] = []
    current: BaseException | None = exc
    while current is not None and current not in chain:
        chain.append(current)
        current = current.__cause__ or current.__context__
    return chain


def describe_import_failure(
    exc: BaseException,
    *,
    prefixes: tuple[str, ...] | None = None,
) -> str | None:
    """Explain an ImportError whose module was loaded from outside the image.

    Walks the exception chain: libraries such as ``pydantic_ai`` re-raise the
    original ``cannot import name`` error as a generic "please install" one.
    Returns ``None`` when every import in the chain is missing entirely or
    resolved inside the interpreter's own prefix — those are ordinary bugs, not
    shadowing.
    """
    roots = prefixes if prefixes is not None else (sys.prefix, sys.base_prefix)
    for link in _exception_chain(exc):
        if not isinstance(link, ImportError):
            continue
        origin = _import_origin(link)
        if origin is None or not _path.isabs(origin):
            continue
        if any(_is_within(origin, root) for root in roots):
            continue
        module = link.name or "a runtime dependency"
        return (
            f"Runtime dependency '{module}' was loaded from outside the runtime bundle "
            f"({origin}), shadowing the bundled copy. Remove or rename that copy so "
            "the bundled version is used."
        )
    return None
