"""Domain event schema invariants (scope_key shape, frozen, typegen-registered)."""

from __future__ import annotations

import pytest
from local_runtime.schemas.export import RUNTIME_SCHEMA_MODELS
from local_runtime.schemas.workspace_events import (
    WORKSPACE_DOMAIN,
    WorkspaceConfigChanged,
    WorkspaceMcpConfigChanged,
    WorkspaceMcpServerError,
    WorkspaceSkillsChanged,
)


def test_workspace_events_carry_domain_and_scope() -> None:
    event = WorkspaceConfigChanged(scope_key="ws1", workspace_id="ws1")
    assert event.domain == WORKSPACE_DOMAIN
    assert event.type == "workspace.config_changed"
    assert event.scope_key == "ws1"
    assert event.workspace_id == "ws1"


def test_mcp_server_error_carries_alias_and_error() -> None:
    event = WorkspaceMcpServerError(
        scope_key="ws1", workspace_id="ws1", server_alias="fs", error="boom"
    )
    assert event.type == "workspace.mcp_server_error"
    assert event.server_alias == "fs"
    assert event.error == "boom"


def test_workspace_events_are_frozen() -> None:
    from pydantic import ValidationError

    event = WorkspaceConfigChanged(scope_key="ws1", workspace_id="ws1")
    with pytest.raises(ValidationError):
        event.workspace_id = "ws2"


def test_workspace_events_registered_for_typegen() -> None:
    for model in (
        WorkspaceConfigChanged,
        WorkspaceSkillsChanged,
        WorkspaceMcpConfigChanged,
        WorkspaceMcpServerError,
    ):
        assert model in RUNTIME_SCHEMA_MODELS
        assert model.model_json_schema()["title"] == model.__name__
