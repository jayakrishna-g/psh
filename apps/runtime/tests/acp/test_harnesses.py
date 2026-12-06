"""Runtime-owned harness choices and backward-compatible chat preferences."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from local_runtime.acp import AcpHarnessConfig
from local_runtime.composer import agent_build_key, normalize_composer_preferences
from local_runtime.schemas.common import ComposerPreferences
from pydantic import ValidationError


def registry(overrides=None):
    try:
        from local_runtime.acp.registry import HarnessRegistry
    except ImportError:
        pytest.fail("Runtime harness discovery has not been implemented")
    return HarnessRegistry(overrides or {})


def test_existing_chats_default_to_the_cairnly_harness():
    for value in (None, {}, {"mode": "edit", "llm_id": "existing-model"}):
        preferences = normalize_composer_preferences(value)
        assert getattr(preferences, "harness_id", None) == "cairnly"
        assert preferences.model_dump()["harness_id"] == "cairnly"


def test_harness_selection_survives_normalization_and_changes_the_build_key():
    preferences = ComposerPreferences.model_validate({"harness_id": "qoder", "mode": "edit"})
    normalized = normalize_composer_preferences(preferences)
    assert getattr(normalized, "harness_id", None) == "qoder"
    assert agent_build_key(normalized) != agent_build_key({"harness_id": "cairnly", "mode": "edit"})


@pytest.mark.parametrize("value", ["", "../qoder", "qoder --unsafe", 12])
def test_harness_identifiers_are_validated(value):
    with pytest.raises(ValidationError):
        ComposerPreferences.model_validate({"harness_id": value})


def test_only_cairnly_ships_built_in(monkeypatch):
    # Every external agent comes from the ACP registry, a local command, or
    # the runtime's own settings: none is built in, Qoder included.
    monkeypatch.setenv("PATH", "")
    choices = registry().list()
    assert [(item.id, item.label, item.kind, item.available) for item in choices] == [
        ("cairnly", "Cairnly", "native", True),
    ]


def test_a_configured_agent_without_its_executable_is_offered_but_unavailable(monkeypatch):
    monkeypatch.setenv("PATH", "")
    choices = registry({"qoder": AcpHarnessConfig(name="Qoder", command="qoder")}).list()
    choice = next(item for item in choices if item.id == "qoder")
    assert choice.available is False and choice.reason


def test_other_acp_harnesses_use_the_same_registry_and_do_not_expose_launch_secrets(tmp_path: Path):
    config = AcpHarnessConfig(
        name="example",
        command=sys.executable,
        args=("agent.py", "--acp"),
        env={"PRIVATE_AGENT_TOKEN": "configured-secret"},
    )
    harnesses = registry({"example": config})
    choice = next(item for item in harnesses.list() if item.id == "example")
    assert choice.kind == "acp" and choice.available is True
    assert "configured-secret" not in choice.model_dump_json()
    assert sys.executable not in choice.model_dump_json()
    resolved = harnesses.resolve("example", cwd=tmp_path)
    assert resolved.command == sys.executable
    assert resolved.args == config.args
    assert resolved.env == config.env
    assert resolved.cwd == tmp_path


def test_unknown_or_unavailable_harnesses_do_not_fall_back_to_cairnly(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("PATH", "")
    harnesses = registry({"qoder": AcpHarnessConfig(name="Qoder", command="qoder")})
    with pytest.raises(ValueError, match="Unknown"):
        harnesses.resolve("unknown", cwd=tmp_path)
    with pytest.raises(ValueError, match="not installed"):
        harnesses.resolve("qoder", cwd=tmp_path)


def test_cairnly_cannot_be_overridden_by_an_acp_executable():
    with pytest.raises(ValueError, match="reserved"):
        registry({"cairnly": AcpHarnessConfig(name="replacement", command=sys.executable)})


def test_catalog_http_endpoint_lists_the_runtimes_harnesses(monkeypatch):
    from types import SimpleNamespace

    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from local_runtime.acp.http_router import router
    from local_runtime.deps import get_session_manager

    monkeypatch.setenv("PATH", "")
    app = FastAPI()
    app.include_router(router)
    # The runtime's own registry: its trusted settings and Settings › Agents.
    harnesses = registry(
        {
            "example": AcpHarnessConfig(name="Example", command=sys.executable),
            "missing": AcpHarnessConfig(name="Missing", command="no-such-agent"),
        }
    )
    app.dependency_overrides[get_session_manager] = lambda: SimpleNamespace(harnesses=harnesses)
    response = TestClient(app).get("/api/execution-harnesses")
    assert response.status_code == 200
    choices = {item["id"]: item for item in response.json()}
    assert choices["cairnly"]["available"] is True
    assert choices["missing"]["available"] is False
    assert choices["example"]["available"] is True


@pytest.mark.asyncio
async def test_external_composer_resolution_does_not_query_cairnly_models_or_tools(monkeypatch):
    from unittest.mock import AsyncMock

    from local_runtime.marketplace import http_router

    gateway = AsyncMock(return_value={})
    monkeypatch.setattr(http_router, "_proxy_gateway_json", gateway)
    result = await http_router.resolve_composer_preferences(
        gateway=object(),
        llm_registry=AsyncMock(),
        auth=AsyncMock(),
        body=ComposerPreferences(harness_id="qoder"),
    )
    assert gateway.await_count == 0
    assert result["selected_llm_id"] is None
    assert result["enabled_mcp_servers"] == []
    assert (
        not {"selected_service", "overrides_enabled", "selected_agent", "bound_mcp_servers"}
        & result.keys()
    )


@pytest.mark.asyncio
async def test_external_chats_never_use_a_stale_native_model_for_titles_or_suggestions():
    from unittest.mock import AsyncMock

    from local_runtime.chat.side_calls import chat_model

    models = AsyncMock()
    result = await chat_model(
        models,
        {"composer_preferences": {"harness_id": "qoder", "llm_id": "old-cairnly-model"}},
    )
    assert result is None
    models.build_model.assert_not_awaited()
