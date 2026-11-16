from __future__ import annotations

from local_runtime.schemas.export import RUNTIME_SCHEMA_MODELS
from pydantic import BaseModel


def test_runtime_schema_export_contains_only_pydantic_models() -> None:
    names = {model.__name__ for model in RUNTIME_SCHEMA_MODELS}
    assert {
        "ChatSummary",
        "WorkspaceSummary",
        "PlanActionResponse",
        "TodoRecord",
        "WorkspaceMemoryFileResponse",
        "CustomizationSettings",
        "McpConfigResponse",
        "SkillInfo",
        "ChatLifecycleSnapshot",
        "ElicitationRequest",
    } <= names
    assert all(issubclass(model, BaseModel) for model in RUNTIME_SCHEMA_MODELS)


