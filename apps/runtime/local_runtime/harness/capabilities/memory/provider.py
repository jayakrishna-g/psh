"""Memory capability provider wiring."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from local_runtime.harness.capabilities.memory.capability import MemoryCapability
from local_runtime.harness.capabilities.registry import harness_capability
from local_runtime.schemas.harness import MemoryCapabilityContext
from pydantic_ai.capabilities import AbstractCapability


@harness_capability("memory")
def build_memory_capabilities(
    ctx: MemoryCapabilityContext,
) -> Sequence[AbstractCapability[Any]]:
    return [
        MemoryCapability(
            repository=ctx.build_repository(),
            writable=ctx.writable,
        )
    ]
