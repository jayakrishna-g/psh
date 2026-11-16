"""Canonical machine-wide memory entry."""

from __future__ import annotations

import structlog

from local_runtime.memory.models import MemoryConflictError, MemoryEntry, MemoryType
from local_runtime.memory.store import MarkdownMemoryStore
from local_runtime.runtime.host_profile import command_shell, host_os

logger = structlog.get_logger(__name__)

MACHINE_MEMORY_NAME = "Machine"
MACHINE_MEMORY_SLUG = "machine"
MACHINE_MEMORY_DESCRIPTION = (
    "Verified machine profile, installed tools, runtimes, stable paths, and durable gotchas."
)
MACHINE_MEMORY_TYPE: MemoryType = "reference"
_PROFILE_HEADING = "## Machine profile"
_PROFILE_PLACEHOLDER = "_No verified stable machine profile recorded yet._"
# Marks the profile lines the runtime writes itself; it rewrites only those.
DETECTED_BY_RUNTIME = "_(detected by the runtime)_"
MACHINE_MEMORY_TEMPLATE = """## Machine profile

_No verified stable machine profile recorded yet._

## Installed tools and runtimes

_No verified machine-wide installations recorded yet._

## Machine gotchas

_No durable machine-specific gotchas recorded yet._"""


def ensure_machine_memory(store: MarkdownMemoryStore) -> MemoryEntry:
    """Create the canonical machine entry once without replacing user data."""

    existing = store.read_entry(MACHINE_MEMORY_SLUG)
    if existing is not None:
        return existing
    try:
        return store.write_entry(
            name=MACHINE_MEMORY_NAME,
            description=MACHINE_MEMORY_DESCRIPTION,
            type=MACHINE_MEMORY_TYPE,
            body=MACHINE_MEMORY_TEMPLATE,
        )
    except MemoryConflictError:
        # Another Chat or API request may have installed the same entry after
        # our initial read. Preserve that winner rather than retrying a write.
        concurrent = store.read_entry(MACHINE_MEMORY_SLUG)
        if concurrent is None:  # pragma: no cover - defensive filesystem race
            raise
        return concurrent


def detected_profile_lines() -> list[str]:
    """What the runtime knows of its host for certain, for the Machine entry."""
    return [
        f"- OS: {host_os()} {DETECTED_BY_RUNTIME}",
        f"- Commands run in: {command_shell()} {DETECTED_BY_RUNTIME}",
    ]


def with_detected_profile(body: str) -> str:
    """``body`` with the runtime's detected host lines at the top of the
    "Machine profile" section, in place of the placeholder and of any detected
    lines written before. Everything else (what the agent or user recorded)
    stays as it is."""
    detected = detected_profile_lines()
    lines = body.split("\n")
    if _PROFILE_HEADING not in lines:
        return "\n".join([_PROFILE_HEADING, "", *detected, "", body])
    start = lines.index(_PROFILE_HEADING)
    end = next(
        (index for index in range(start + 1, len(lines)) if lines[index].startswith("## ")),
        len(lines),
    )
    kept = [
        line
        for line in lines[start + 1 : end]
        if DETECTED_BY_RUNTIME not in line and line.strip() != _PROFILE_PLACEHOLDER
    ]
    while kept and not kept[0].strip():
        kept.pop(0)
    while kept and not kept[-1].strip():
        kept.pop()
    section = ["", *detected, *(["", *kept] if kept else []), ""]
    return "\n".join([*lines[: start + 1], *section, *lines[end:]])


def provision_machine_memory(store: MarkdownMemoryStore) -> MemoryEntry | None:
    """Best-effort canonical entry provisioning at optional-memory boundaries.

    The entry also carries the host profile the runtime detects (its OS and the
    shell commands run in), refreshed here so it stays right when the OS is
    updated; the system prompt points the agent at this entry.
    """

    try:
        entry = ensure_machine_memory(store)
        body = with_detected_profile(entry.body)
        if body == entry.body:
            return entry
        try:
            return store.write_entry(
                name=entry.name,
                description=entry.description,
                type=entry.type,
                body=body,
                expected_revision=entry.revision,
            )
        except MemoryConflictError:
            # Someone else just wrote it; the next build refreshes the profile.
            return store.read_entry(MACHINE_MEMORY_SLUG)
    except Exception as exc:
        # Memory is an optional capability. A full, read-only, malformed, or
        # otherwise unavailable store must not prevent the agent from starting.
        # Log only the exception type so user memory and paths stay private.
        logger.warning(
            "machine_memory_provisioning_failed",
            error_type=type(exc).__name__,
        )
        return None


def reset_machine_memory(store: MarkdownMemoryStore) -> MemoryEntry:
    """Forget recorded machine facts while retaining the dedicated entry."""

    existing = store.read_entry(MACHINE_MEMORY_SLUG)
    if existing is None:
        return ensure_machine_memory(store)
    return store.write_entry(
        name=MACHINE_MEMORY_NAME,
        description=MACHINE_MEMORY_DESCRIPTION,
        type=MACHINE_MEMORY_TYPE,
        body=MACHINE_MEMORY_TEMPLATE,
        expected_revision=existing.revision,
    )


__all__ = [
    "MACHINE_MEMORY_DESCRIPTION",
    "MACHINE_MEMORY_NAME",
    "MACHINE_MEMORY_SLUG",
    "MACHINE_MEMORY_TEMPLATE",
    "MACHINE_MEMORY_TYPE",
    "ensure_machine_memory",
    "provision_machine_memory",
    "reset_machine_memory",
    "with_detected_profile",
]
