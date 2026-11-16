"""Durable workspace and chat scratchpad storage.

The package deliberately owns only scratchpad domain and persistence concerns.
Agent capabilities and client/provider integrations bind to the public models
and :class:`ScratchpadService` without teaching this layer about a UI or model.
"""

from local_runtime.scratchpad.contracts import (
    ScratchpadConversationSnapshot,
    ScratchpadLimits,
)
from local_runtime.scratchpad.schema import (
    AnnotationDescriptor,
    AnnotationTarget,
    ArtifactAnnotationTarget,
    ChatScratchpadManifest,
    DiffAnnotationTarget,
    DraftScratchpadManifest,
    FileAnnotationTarget,
    LocalPathTarget,
    MessageAnnotationTarget,
    ScratchpadRunScope,
    ScratchRef,
    ScratchRefInput,
    ScratchResolvedRef,
    ScratchType,
)
from local_runtime.scratchpad.service import ScratchpadService

__all__ = [
    "AnnotationDescriptor",
    "AnnotationTarget",
    "ArtifactAnnotationTarget",
    "ChatScratchpadManifest",
    "DiffAnnotationTarget",
    "DraftScratchpadManifest",
    "FileAnnotationTarget",
    "LocalPathTarget",
    "MessageAnnotationTarget",
    "ScratchRef",
    "ScratchRefInput",
    "ScratchResolvedRef",
    "ScratchType",
    "ScratchpadLimits",
    "ScratchpadConversationSnapshot",
    "ScratchpadRunScope",
    "ScratchpadService",
]
