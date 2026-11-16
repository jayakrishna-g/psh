"""Artifacts capability provider wiring."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.capabilities.artifact.capability import ArtifactsCapability
from local_runtime.harness.capabilities.artifact.render import ArtifactRenderer
from local_runtime.harness.capabilities.registry import harness_capability
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from pydantic_ai.capabilities import AbstractCapability


@dataclass(frozen=True)
class ArtifactsCapabilityContext:
    workspace_id: str | None = None
    chat_id: str | None = None
    artifact_store: ArtifactStore | None = None
    renderer: ArtifactRenderer | None = None
    can_see_images: bool = False
    review: bool = False


@harness_capability("artifacts")
def build_artifacts_capabilities(
    ctx: ArtifactsCapabilityContext,
) -> Sequence[AbstractCapability[Any]]:
    return [
        ArtifactsCapability(
            workspace_id=ctx.workspace_id,
            chat_id=ctx.chat_id,
            artifact_store=ctx.artifact_store,
            renderer=ctx.renderer,
            can_see_images=ctx.can_see_images,
            review=ctx.review,
        )
    ]
