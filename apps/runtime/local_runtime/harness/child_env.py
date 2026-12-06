"""Child-environment isolation for agent shells.

The runtime daemon itself runs with a block of ``CAIRNLY_*`` identity and storage
variables (``CAIRNLY_HOME``, ``CAIRNLY_DATA_DIR``, ``CAIRNLY_RUNTIME_INSTANCE_DIR``, …)
published by the desktop's ``runtimeInstanceEnv()``. The daemon *needs* them:
they are how it resolves its data root, instance lock, and log paths at startup.

But agent shells are a different trust boundary. Historically the harness
spawned them without an explicit ``env=``, so every agent command inherited
the daemon's whole environ. Tooling spawned from an agent then silently
attached to the *live* runtime install — its data dir, lock, and registry —
contending with the desktop app the user is actually running (the exact
failure mode behind the ``runtime_storage_owned`` / data-dir-hijack bugs this
repo has already seen once per worktree).

This module strips the runtime-identity block from the environment inherited
by agent shell children. The daemon keeps its own environment untouched; MCP
stdio servers were never exposed (pydantic_ai builds them a minimal default
env).

Deliberately NOT stripped: ordinary user environment (HOME, PATH, proxies,
third-party credentials). Agent commands are expected to behave like a normal
developer shell minus Cairnly's own control-plane variables. PATH removes the
packaged interpreter and appends a separate rg-only fallback directory. User
tools keep precedence over bundled rg; the runtime interpreter stays isolated (see ``env_isolation.user_path``).
"""

from __future__ import annotations

import os
from collections.abc import Mapping

from local_runtime import env_isolation
from local_runtime.harness.bundled_bin import publish_bundled_script, script_names
from local_runtime.settings import runtime_install_root

# Runtime identity/storage variables published by ``runtimeInstanceEnv()``
# (runtime-bindings/src/node-runtime/runtime-bootstrap.ts). They configure the
# DAEMON; no agent-spawned command should read them. Keep both naming eras:
# CAIRNLY_RUNTIME_INSTANCE (legacy) and CAIRNLY_RUNTIME_CLIENT_ID (current).
RUNTIME_IDENTITY_ENV_KEYS: tuple[str, ...] = (
    # Storage roots — reading these lets child tooling write into or lock the
    # live runtime's data dir, SQLite databases, and logs.
    "CAIRNLY_HOME",
    "CAIRNLY_DATA_DIR",
    "CAIRNLY_RUNTIME_HOME",
    "CAIRNLY_LOG_DIR",
    "CAIRNLY_RUNTIME_INSTANCE_DIR",
    "CAIRNLY_RUNTIME_LOG_DIR",
    "CAIRNLY_RUNTIME_LOG_ID",
    # Instance/client identity — children posing as the desktop's runtime
    # claim ownership during storage-owner arbitration (cli.py reads these to
    # decide which lock records may be reclaimed).
    "CAIRNLY_RUNTIME_INSTANCE",
    "CAIRNLY_RUNTIME_INSTANCE_ID",
    "CAIRNLY_RUNTIME_CLIENT_ID",
    "CAIRNLY_RUNTIME_CLIENT_UID",
    "CAIRNLY_RUNTIME_CLIENT_UID_HASH",
    "CAIRNLY_RUNTIME_PLATFORM_KEY",
    "CAIRNLY_RUNTIME_VERSION",
    # Registry/ownership bookkeeping files.
    "CAIRNLY_RUNTIME_REGISTRY_RECORD",
    # In-daemon wiring that must not leak to arbitrary commands: the desktop
    # MCP endpoint and its bearer token, plus the variant-file path that
    # redirects every Cairnly-aware tool onto this install's variant.
    "CAIRNLY_DESKTOP_MCP_URL",
    "CAIRNLY_DESKTOP_MCP_TOKEN",
    "CAIRNLY_VARIANT_FILE",
    "CAIRNLY_VARIANT",
    "CAIRNLY_RUNTIME_COMMAND",
    # PyApp/packaged-runtime install state. PYAPP_COMMAND_NAME is set by the
    # pyapp launcher itself; a child that reads it (plus PYAPP) can locate and
    # invoke the packaged runtime binary directly.
    "PYAPP",
    "PYAPP_COMMAND_NAME",
    "PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME",
    # Package-manager cache pinning: uv (and tools that shell out to it) would
    # resolve and build against the daemon's toolchain-managed cache instead
    # of the user's own, silently sharing mutable state with the live install.
    "UV_CACHE_DIR",
    # The daemon sets PYTHONNOUSERSITE for its own Python children; it must
    # not leak to agent shells, where it would hide the user's site-packages
    # from their own scripts and pip install --user tooling.
    "PYTHONNOUSERSITE",
)

# Every other ``CAIRNLY_*`` variable is scrubbed by default rather than leaked by
# default, so new identity vars are isolated without being listed. Extend this
# set only with a documented agent-side consumer.

_ALLOWED_CAIRNLY_KEYS: frozenset[str] = frozenset()

# Prefixes for the default-deny rule above (kept separate so the blocklist can
# stay explicit while still catching future CAIRNLY_ additions).
_CAIRNLY_PREFIX = "CAIRNLY_"

# POSIX ``ENV`` / bash ``BASH_ENV`` name a script sourced by every ``sh -c``.
# CI images (NVIDIA CUDA) set ``ENV=/etc/shinit_v2``, which appends toolchain
# dirs to PATH after we already isolated it. Those hooks must not leak into
# agent shells or the child's PATH is no longer the user's.
_SHELL_INIT_ENV_KEYS: tuple[str, ...] = (
    "ENV",
    "BASH_ENV",
)


def _is_shell_init_hook(key: str, value: str) -> bool:
    """Whether this is really a shell-init hook and not someone's variable.

    ``BASH_ENV`` has one meaning, so its presence is enough. ``ENV`` is the
    POSIX equivalent, but it is also one of the most common names for an
    application's environment -- ``ENV=production`` is not a hook, and
    dropping it takes a variable the user's own commands expect, silently.
    So ``ENV`` counts only when it names a file we would otherwise source.
    """

    if key != "ENV":
        return True
    try:
        return bool(value) and os.path.isfile(value)
    except OSError:
        return False


def scrub_env_keys(base_env: Mapping[str, str] | None = None) -> list[str]:
    """Keys that must NOT be inherited by an agent shell child.

    The explicit blocklist plus every other ``CAIRNLY_*`` key present in the
    environment (default-deny for Cairnly's control-plane namespace).
    """
    source = os.environ if base_env is None else base_env
    keys = [key for key in source if key in RUNTIME_IDENTITY_ENV_KEYS]
    keys += [
        key
        for key in source
        if key in _SHELL_INIT_ENV_KEYS and _is_shell_init_hook(key, source[key])
    ]
    keys += [
        key
        for key in source
        if key.startswith(_CAIRNLY_PREFIX) and key not in _ALLOWED_CAIRNLY_KEYS
    ]
    return keys


def child_shell_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    """Return the environment an agent shell child should inherit.

    Strips the runtime identity/storage block and every other ``CAIRNLY_*``
    variable. Callers pass the result as ``env=`` to their spawn; passing
    ``env=`` at all changes one subtle default — children no longer re-receive
    the daemon's own ``os.environ`` object — which is exactly the intent.

    PATH is edited in order. PyApp's runtime interpreter directories come off,
    so a bare ``python``/``pip`` is the user's own. Bundled rg is then appended
    as a fallback.
    """
    source = os.environ if base_env is None else base_env
    drop = set(scrub_env_keys(source))
    env = {k: v for k, v in source.items() if k not in drop}
    if "PATH" in env:
        env["PATH"] = env_isolation.user_path(env["PATH"])

    rg_dir = publish_bundled_script(
        script_names("rg", os.name), runtime_install_root() / "toolchain" / "rg"
    )
    if rg_dir is not None:
        entry = str(rg_dir)
        segments = [p for p in env.get("PATH", "").split(os.pathsep) if p and p != entry]
        env["PATH"] = os.pathsep.join([*segments, entry])
    return env
