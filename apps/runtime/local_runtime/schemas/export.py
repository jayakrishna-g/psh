"""Stable Pydantic schema export surface for TypeScript generation."""

from __future__ import annotations

from typing import Any

from local_runtime.acp.registry import HarnessDescriptor
from local_runtime.chatlifecycle.schema import (
    ChatLifecycleSnapshot,
    ChatLifecycleTransition,
)
from local_runtime.network.schema import NetworkTransitioned
from local_runtime.schemas.auth import (
    FinalizeAuthScopeRequest,
    FinalizeAuthScopeResponse,
)
from local_runtime.schemas.auth_events import AuthTransitioned
from local_runtime.schemas.chat import (
    ChatCreateRequest,
    ChatMessageRecord,
    ChatRecord,
    ChatSummary,
    ChatUpdateRequest,
    ChatUsageSummary,
    CreateChatMessageRequest,
    ForkChatRequest,
)
from local_runtime.schemas.common import ClientContext, ComposerPreferences, LocalToolSummary
from local_runtime.schemas.customization import (
    CustomizationSettings,
    UpdateCustomizationRequest,
)
from local_runtime.schemas.elicitation import (
    ElicitationRequest,
    ElicitationResponse,
    Question,
)
from local_runtime.schemas.events import RuntimeEvent
from local_runtime.schemas.harness import ModeProfile
from local_runtime.schemas.mcp import (
    BulkUpdateRequest,
    McpConfigResponse,
    McpServerEntry,
    RuntimeMcpServerEntry,
    UpdateMcpServerRequest,
)
from local_runtime.schemas.mcp_events import (
    McpServerConnected,
    McpServerDegraded,
    McpServerDisconnected,
    McpServerFailed,
)
from local_runtime.schemas.memory import (
    WorkspaceMemoryFileItem,
    WorkspaceMemoryFileMetadata,
    WorkspaceMemoryFileResponse,
    WorkspaceMemoryIndexResponse,
)
from local_runtime.schemas.plan import (
    AcceptPlanRequest,
    PlanActionResponse,
    PlanDetail,
    PlanFeedbackRequest,
    PlanSummary,
)
from local_runtime.schemas.skills import (
    InstallSkillRequest,
    InstallSkillResponse,
    SkillInfo,
)
from local_runtime.schemas.storage import (
    BuiltChatRuntime,
    PersistedTurn,
    PreparedTurn,
    RuntimeInternalModel,
    TurnPersistenceInput,
)
from local_runtime.schemas.todo import TodoRecord
from local_runtime.schemas.workspace import (
    WorkspaceCreateRequest,
    WorkspaceDetail,
    WorkspaceRow,
    WorkspaceSummary,
)
from local_runtime.schemas.workspace_events import (
    WorkspaceConfigChanged,
    WorkspaceMcpConfigChanged,
    WorkspaceMcpServerError,
    WorkspaceSkillsChanged,
)
from local_runtime.scratchpad.schema import (
    CreateScratchDraftRequest,
    DraftScratchpadManifest,
    ScratchDraftItem,
    ScratchpadProviderAvailability,
    ScratchpadProvidersResponse,
    ScratchRef,
    ScratchRefInput,
    StageLocalPathScratchRequest,
)

RUNTIME_SCHEMA_MODELS: tuple[type[Any], ...] = (
    HarnessDescriptor,
    ComposerPreferences,
    ClientContext,
    LocalToolSummary,
    FinalizeAuthScopeRequest,
    FinalizeAuthScopeResponse,
    CustomizationSettings,
    UpdateCustomizationRequest,
    RuntimeEvent,
    ChatLifecycleTransition,
    ChatLifecycleSnapshot,
    ElicitationRequest,
    ElicitationResponse,
    Question,
    ChatCreateRequest,
    ChatUpdateRequest,
    ChatUsageSummary,
    ChatSummary,
    ChatMessageRecord,
    ChatRecord,
    CreateChatMessageRequest,
    ForkChatRequest,
    ScratchRefInput,
    ScratchRef,
    ScratchDraftItem,
    DraftScratchpadManifest,
    CreateScratchDraftRequest,
    StageLocalPathScratchRequest,
    ScratchpadProviderAvailability,
    ScratchpadProvidersResponse,
    WorkspaceCreateRequest,
    WorkspaceRow,
    WorkspaceSummary,
    WorkspaceDetail,
    PlanSummary,
    PlanDetail,
    AcceptPlanRequest,
    PlanFeedbackRequest,
    PlanActionResponse,
    WorkspaceMemoryFileItem,
    WorkspaceMemoryIndexResponse,
    WorkspaceMemoryFileMetadata,
    WorkspaceMemoryFileResponse,
    TodoRecord,
    McpServerEntry,
    RuntimeMcpServerEntry,
    McpConfigResponse,
    UpdateMcpServerRequest,
    BulkUpdateRequest,
    SkillInfo,
    InstallSkillRequest,
    InstallSkillResponse,
    ModeProfile,
    RuntimeInternalModel,
    BuiltChatRuntime,
    PreparedTurn,
    TurnPersistenceInput,
    PersistedTurn,
    WorkspaceConfigChanged,
    WorkspaceSkillsChanged,
    WorkspaceMcpConfigChanged,
    WorkspaceMcpServerError,
    McpServerConnected,
    McpServerDegraded,
    McpServerFailed,
    McpServerDisconnected,
    NetworkTransitioned,
    AuthTransitioned,
)

__all__ = [model.__name__ for model in RUNTIME_SCHEMA_MODELS] + [
    "RUNTIME_SCHEMA_MODELS",
]
