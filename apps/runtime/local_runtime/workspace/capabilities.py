"""Workspace-scoped skills toolset.

Manages the ``pydantic-ai-skills`` ``SkillsToolset`` so the agent can
progressively discover skills from five locations. ``SkillsToolset`` uses
last-listed-wins for duplicate names, so the read-only defaults come last:

1. ``~/.agents/skills/``           — cross-agent global
2. ``~/.cairnly/skills/``              — cairnly global
3. ``<workspace>/.agents/skills/`` — cross-agent project
4. ``<workspace>/.cairnly/skills/``    — cairnly project
5. packaged runtime bundle          — read-only defaults, highest precedence

Filesystem operations and command execution come from the harness' native
console toolset, not this registry.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from pathlib import Path

import structlog
from pydantic_ai_skills import SkillsToolset

from local_runtime.settings import data_dir
from local_runtime.skills.bundled import bundled_skill_directories
from local_runtime.skills.toolset import build_skills_toolset

logger = structlog.get_logger(__name__)


@dataclass(frozen=True)
class PreparedSkills:
    """A built skills toolset, numbered in build order, not yet published."""

    number: int
    directories: list[Path]
    toolset: SkillsToolset | None


class CapabilityRegistry:
    """Builds the skills toolset for a workspace.

    Reads from the six canonical skill locations (see module docstring).
    If none of them exist, ``skills_toolset`` stays ``None`` and no skills
    tools are advertised.
    """

    def __init__(self, workspace_root: Path, user_data_dir: Path | None = None) -> None:
        self.workspace_root = workspace_root
        self.user_data_dir = user_data_dir
        self._skills_toolset: SkillsToolset | None = None
        self._skill_directories: list[Path] = []
        # Skills are built on worker threads (initialize and a watcher refresh
        # can overlap): one build at a time, numbered, and a build only
        # replaces the published one if it started later, so the directories
        # and the toolset always come from the same, newest resolution.
        self._build_lock = threading.Lock()
        self._publish_lock = threading.Lock()
        self._built = 0
        self._published = 0

    def _resolve_directories(self) -> list[Path]:
        """Return the existing skill directories in discovery order."""
        global_data = (self.user_data_dir or data_dir()).resolve()
        candidates = [
            Path.home() / ".agents" / "skills",
            global_data / "skills",
            self.workspace_root / ".agents" / "skills",
            self.workspace_root / ".cairnly" / "skills",
            *bundled_skill_directories(),
        ]
        return [p.resolve() for p in candidates if p is not None and p.is_dir()]

    def prepare(self, *, refresh: bool = False) -> PreparedSkills:
        """Build the skills toolset without publishing it (safe on a worker thread).

        ``refresh`` rescans every directory instead of trusting the discovery
        cache, for reloads triggered by an observed change.
        """
        with self._build_lock:
            self._built += 1
            number = self._built
            directories = self._resolve_directories()
            toolset = (
                build_skills_toolset(directories, refresh=refresh)
                if directories
                else None
            )
        return PreparedSkills(number=number, directories=directories, toolset=toolset)

    def publish(self, prepared: PreparedSkills) -> bool:
        """Make ``prepared`` current unless a later build is already published."""
        with self._publish_lock:
            if prepared.number <= self._published:
                return False
            previous = self._skill_directories
            self._published = prepared.number
            self._skill_directories = prepared.directories
            self._skills_toolset = prepared.toolset
        if previous != prepared.directories:
            logger.info(
                "Skill directories changed" if previous else "Skills toolset initialized",
                before=[str(p) for p in previous],
                after=[str(p) for p in prepared.directories],
            )
        return True

    def initialize(self) -> None:
        self.publish(self.prepare())

    def reload(self) -> None:
        """Rebuild the toolset from a fresh scan.

        We construct a fresh ``SkillsToolset`` rather than calling
        ``self._skills_toolset.reload()`` because the *set of directories*
        may have changed (e.g. the user just created ``~/.cairnly/skills/``).
        """
        self.publish(self.prepare(refresh=True))

    @property
    def skills_toolset(self) -> SkillsToolset | None:
        return self._skills_toolset

    @property
    def skill_directories(self) -> list[Path]:
        return list(self._skill_directories)
