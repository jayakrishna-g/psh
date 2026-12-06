from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi import HTTPException
from local_runtime.mcp import http_router as mcp_router
from local_runtime.schemas.mcp import (
    BulkUpdateRequest,
    McpServerEntry,
    UpdateMcpServerRequest,
)


class _Auth:
    async def get_authenticated_user(self):
        return None


class _Gateway:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    async def request_json(self, *, method, path, gateway_url=None, json_body=None):
        self.calls.append(
            {
                "method": method,
                "path": path,
                "gateway_url": gateway_url,
                "json_body": json_body,
            }
        )
        return {"ok": True}


def test_require_workspace_rejects_missing_path(tmp_path: Path) -> None:
    with pytest.raises(HTTPException) as exc:
        mcp_router._require_workspace(str(tmp_path / "missing"))

    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_workspace_mcp_config_round_trips_server_entries(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    updated = await mcp_router.update_mcp_config(
        _Auth(),
        BulkUpdateRequest(
            mcp_servers={
                "docs": McpServerEntry(
                    command="uvx",
                    args=["docs-server"],
                    env={"TOKEN": "secret"},
                    required=True,
                )
            }
        ),
        workspace_root=str(workspace),
    )

    assert updated.scope == "workspace"
    assert updated.workspace_root == str(workspace.resolve())
    assert updated.mcp_servers["docs"].command == "uvx"

    raw = json.loads((workspace / ".cairnly" / "mcp.json").read_text())
    assert raw == {
        "mcpServers": {
            "docs": {
                "command": "uvx",
                "args": ["docs-server"],
                "env": {"TOKEN": "secret"},
                "required": True,
            }
        }
    }

    gateway = _Gateway()
    added = await mcp_router.add_mcp_server(
        _Auth(),
        gateway,
        UpdateMcpServerRequest(
            alias="search",
            entry=McpServerEntry(url="https://mcp.example.test"),
        ),
        workspace_root=str(workspace),
    )

    assert set(added.mcp_servers) == {"docs", "search"}
    assert gateway.calls == [
        {
            "method": "POST",
            "path": "/v1/store/downloads",
            "gateway_url": None,
            "json_body": {
                "resource_type": "mcp_server",
                "resource_id": "search",
                "source": "marketplace",
            },
        }
    ]

    mcp_router.remove_mcp_server("docs", workspace_root=str(workspace))
    final = await mcp_router.get_mcp_config(_Auth(), workspace_root=str(workspace))

    assert set(final.mcp_servers) == {"search"}


@pytest.mark.asyncio
async def test_mcp_install_metric_uses_canonical_registry_identity(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    gateway = _Gateway()

    await mcp_router.add_mcp_server(
        _Auth(),
        gateway,
        UpdateMcpServerRequest(
            alias="acme-files",
            entry=McpServerEntry(command="npx", args=["-y", "@acme/files@2.0.0"]),
            catalog_resource_id="io.github.acme/files",
            catalog_source="mcp-registry",
            catalog_metadata={
                "registry_name": "io.github.acme/files",
                "display_name": "Files",
                "description": "Secure filesystem tools.",
                "version": "2.0.0",
                "transport": "stdio",
                "command": "npx",
                "author": "acme",
            },
        ),
        workspace_root=str(workspace),
    )

    assert gateway.calls == [
        {
            "method": "POST",
            "path": "/v1/store/downloads",
            "gateway_url": None,
            "json_body": {
                "resource_type": "mcp_server",
                "resource_id": "io.github.acme/files",
                "source": "mcp-registry",
                "metadata": {
                    "registry_name": "io.github.acme/files",
                    "display_name": "Files",
                    "description": "Secure filesystem tools.",
                    "version": "2.0.0",
                    "transport": "stdio",
                    "command": "npx",
                    "author": "acme",
                },
            },
        }
    ]
