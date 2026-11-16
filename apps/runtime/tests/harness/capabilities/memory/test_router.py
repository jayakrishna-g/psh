"""Tests for workspace memory API routes."""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient
from local_runtime.main import create_runtime_app
from local_runtime.memory import (
    MACHINE_MEMORY_DESCRIPTION,
    MACHINE_MEMORY_TEMPLATE,
    MACHINE_MEMORY_TYPE,
    with_detected_profile,
)
from local_runtime.memory.store import MAX_ENTRY_BODY_BYTES, MAX_TOTAL_BODY_BYTES
from local_runtime.persistence.files.file_layout import global_memory_dir, workspace_memory_dir
from local_runtime.persistence.workspace.workspace_memory import MemoryStore


def _create_workspace(client: TestClient, runtime_settings: Any) -> str:
    return client.post(
        "/api/workspaces",
        json={"workspace_root": str(runtime_settings.default_cwd)},
    ).json()["workspace_id"]


def _memory_store(runtime_settings: Any, workspace_id: str) -> MemoryStore:
    return MemoryStore(workspace_memory_dir(runtime_settings.resolved_data_dir, workspace_id))


def _global_memory_store(runtime_settings: Any) -> MemoryStore:
    return MemoryStore(global_memory_dir(runtime_settings.resolved_data_dir))


def test_memory_route_returns_virtual_empty_index(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id = _create_workspace(client, runtime_settings)

        index_response = client.get(f"/api/workspaces/{workspace_id}/memory")
        file_response = client.get(f"/api/workspaces/{workspace_id}/memory/MEMORY.md")

    assert index_response.status_code == 200
    assert index_response.json() == {
        "default_path": "MEMORY.md",
        "files": [
            {
                "path": "MEMORY.md",
                "name": "MEMORY.md",
                "kind": "file",
                "type": None,
                "description": None,
            }
        ],
    }
    assert file_response.status_code == 200
    assert "No memory entries." in file_response.json()["markdown"]


def test_memory_route_lists_and_reads_entry(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id = _create_workspace(client, runtime_settings)
        _memory_store(runtime_settings, workspace_id).write_entry(
            name="User role",
            description="Senior backend engineer.",
            type="user",
            body="Prefers terse responses.",
        )

        index_response = client.get(f"/api/workspaces/{workspace_id}/memory")
        file_response = client.get(f"/api/workspaces/{workspace_id}/memory/user_role.md")

    assert index_response.status_code == 200
    paths = [item["path"] for item in index_response.json()["files"]]
    assert paths == ["MEMORY.md", "user_role.md"]

    assert file_response.status_code == 200
    body = file_response.json()
    assert body["path"] == "user_role.md"
    assert body["markdown"] == "Prefers terse responses."
    assert body["metadata"] == {
        "kind": "entry",
        "slug": "user_role",
        "name": "User role",
        "description": "Senior backend engineer.",
        "type": "user",
    }


def test_global_and_workspace_memory_routes_are_isolated(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id = _create_workspace(client, runtime_settings)
        _global_memory_store(runtime_settings).write_entry(
            name="Response style",
            description="Personal response preference.",
            type="user",
            body="Prefer concise answers.",
        )
        _memory_store(runtime_settings, workspace_id).write_entry(
            name="Build command",
            description="Project build command.",
            type="project",
            body="Run npm build.",
        )

        global_index = client.get("/api/memory")
        global_file = client.get("/api/memory/response_style.md")
        workspace_index = client.get(f"/api/workspaces/{workspace_id}/memory")

    assert global_index.status_code == 200
    assert [item["path"] for item in global_index.json()["files"]] == [
        "MEMORY.md",
        "machine.md",
        "response_style.md",
    ]
    assert global_file.status_code == 200
    assert global_file.json()["markdown"] == "Prefer concise answers."
    assert [item["path"] for item in workspace_index.json()["files"]] == [
        "MEMORY.md",
        "build_command.md",
    ]


def test_global_memory_route_seeds_dedicated_machine_entry(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        index_response = client.get("/api/memory")
        file_response = client.get("/api/memory/machine.md")
        repeated_index = client.get("/api/memory")

    assert index_response.status_code == 200
    assert [item["path"] for item in index_response.json()["files"]] == [
        "MEMORY.md",
        "machine.md",
    ]
    assert repeated_index.json() == index_response.json()
    assert file_response.status_code == 200
    assert file_response.json() == {
        "path": "machine.md",
        # The template, with the host profile the runtime detects.
        "markdown": with_detected_profile(MACHINE_MEMORY_TEMPLATE),
        "metadata": {
            "kind": "entry",
            "slug": "machine",
            "name": "Machine",
            "description": MACHINE_MEMORY_DESCRIPTION,
            "type": MACHINE_MEMORY_TYPE,
        },
    }


def test_global_memory_route_survives_machine_provisioning_failure(
    runtime_settings: Any,
) -> None:
    root = global_memory_dir(runtime_settings.resolved_data_dir)
    root.mkdir(parents=True)
    body = "x" * MAX_ENTRY_BODY_BYTES
    for index in range(MAX_TOTAL_BODY_BYTES // MAX_ENTRY_BODY_BYTES):
        (root / f"entry_{index}.md").write_text(body, encoding="utf-8")
    app = create_runtime_app(runtime_settings)

    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.get("/api/memory")

    assert response.status_code == 200
    paths = [item["path"] for item in response.json()["files"]]
    assert "machine.md" not in paths
    assert "entry_0.md" in paths


def test_memory_route_returns_index_content(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id = _create_workspace(client, runtime_settings)
        _memory_store(runtime_settings, workspace_id).write_entry(
            name="Project status",
            description="Current sprint.",
            type="project",
            body="Viewer underway.",
        )

        response = client.get(f"/api/workspaces/{workspace_id}/memory/MEMORY.md")

    assert response.status_code == 200
    assert "[Project status](./project_status.md)" in response.json()["markdown"]
    assert response.json()["metadata"]["kind"] == "index"


def test_memory_route_returns_404_for_unknown_workspace(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/workspaces/ws_missing/memory")

    assert response.status_code == 404


def test_memory_route_rejects_unknown_and_invalid_paths(runtime_settings: Any) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        workspace_id = _create_workspace(client, runtime_settings)

        unknown = client.get(f"/api/workspaces/{workspace_id}/memory/unknown.md")
        non_markdown = client.get(f"/api/workspaces/{workspace_id}/memory/unknown.txt")
        traversal = client.get(f"/api/workspaces/{workspace_id}/memory/..%2Fsecret.md")
        nested = client.get(f"/api/workspaces/{workspace_id}/memory/folder%2Fentry.md")

    assert unknown.status_code == 404
    assert non_markdown.status_code == 400
    assert traversal.status_code == 400
    assert nested.status_code == 400
