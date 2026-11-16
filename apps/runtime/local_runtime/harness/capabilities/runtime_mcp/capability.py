"""Runtime-managed MCP capability wrapper."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from local_runtime.harness.context_tokens import mcp_source_id
from local_runtime.harness.deps import HarnessDeps
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.toolsets import AbstractToolset


@dataclass
class RuntimeDefaultMCPCapability(AbstractCapability[HarnessDeps]):
    """Expose one runtime-managed default MCP server as an agent toolset."""

    server_id: str
    toolset: AbstractToolset[Any] | None = field(default=None, repr=False)
    instructions: str | None = None

    def __post_init__(self) -> None:
        # Named for its server, so the context breakdown can attribute its
        # tools and guidance to it (and two servers never merge in one run).
        if self.id is None:
            self.id = mcp_source_id(self.server_id)

    def get_toolset(self) -> AbstractToolset[Any] | None:
        return self.toolset

    def get_instructions(self) -> str | None:
        # Only present because the toolset built (auth ok, not disabled), so
        # this guidance enters the prompt exactly when the tools are available.
        return self.instructions or None
