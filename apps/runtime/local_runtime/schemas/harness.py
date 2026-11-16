"""Pydantic schemas for harness configuration and capability context."""

from __future__ import annotations

from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict

from local_runtime.memory import MarkdownMemoryStore, ScopedMemoryRepository

HarnessMode = Literal["edit", "plan", "dangerous-edit"]


class ModeProfile(BaseModel):
    """Frozen description of how one harness mode behaves."""

    model_config = ConfigDict(frozen=True)

    name: HarnessMode
    prompt_filename: str
    include_execute: bool
    # Advertise the background-process tools (run_in_background / read_output /
    # kill_shell). run_in_background is gated by the same execute policy.
    include_background: bool
    hide_mutating_tools: bool
    require_write_approval: bool
    require_execute_approval: bool
    use_permission_evaluator: bool
    expose_plan_writer: bool


class MemoryCapabilityContext(BaseModel):
    model_config = ConfigDict(arbitrary_types_allowed=True, frozen=True)

    repository: ScopedMemoryRepository | None = None
    global_store: MarkdownMemoryStore | None = None
    workspace_store: MarkdownMemoryStore | None = None
    # Compatibility for older harness callers that configure only workspace memory.
    store: MarkdownMemoryStore | None = None
    root: Path | None = None
    writable: bool = True

    def build_repository(self) -> ScopedMemoryRepository | None:
        if self.repository is not None:
            return self.repository
        workspace_store = self.workspace_store or self.store
        if workspace_store is None and self.root is not None:
            workspace_store = MarkdownMemoryStore(self.root)
        if self.global_store is None and workspace_store is None:
            return None
        return ScopedMemoryRepository(
            global_store=self.global_store,
            workspace_store=workspace_store,
        )
