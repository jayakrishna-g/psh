from __future__ import annotations

import base64

from fastapi import FastAPI
from fastapi.testclient import TestClient
from local_runtime.deps import get_workspace_registry
from local_runtime.mcp.apps_http_router import router


class _ResourceContent:
    text = "<html><body>hello app</body></html>"


class _ResourceResult:
    contents = [_ResourceContent()]


class _BinaryResourceContent:
    data = b"<html><body>binary app</body></html>"
    media_type = "text/html"


class _BlobResourceContent:
    blob = base64.b64encode(b"<html><body>blob app</body></html>").decode("ascii")
    mimeType = "text/html"


class _AdvertisedResource:
    def __init__(self, uri: str) -> None:
        self.uri = uri


class _Server:
    def __init__(
        self,
        result: object | None = None,
        *,
        resources: list[object] | None = None,
        results_by_uri: dict[str, object] | None = None,
    ) -> None:
        self.read_uris: list[str] = []
        self.list_resource_calls = 0
        self.result = result
        self.resources = resources or []
        self.results_by_uri = results_by_uri or {}
        self.tool_calls: list[tuple[str, dict[str, object], dict[str, object] | None]] = []
        self.tool_result: object = {"ok": True}

    async def read_resource(self, uri: str) -> object:
        self.read_uris.append(uri)
        if uri in self.results_by_uri:
            return self.results_by_uri[uri]
        if self.result is not None:
            return self.result
        return _ResourceResult()

    async def list_resources(self) -> list[object]:
        self.list_resource_calls += 1
        return self.resources

    async def direct_call_tool(
        self,
        name: str,
        arguments: dict[str, object],
        metadata: dict[str, object] | None = None,
    ) -> object:
        self.tool_calls.append((name, arguments, metadata))
        return self.tool_result


class _Pool:
    def __init__(self, servers: dict[str, _Server]) -> None:
        self._servers = servers

    def get(self, alias: str) -> _Server | None:
        return self._servers.get(alias)


class _Workspace:
    def __init__(self, workspace_id: str, servers: dict[str, _Server]) -> None:
        self.workspace_id = workspace_id
        self.pool = _Pool(servers)


class _Registry:
    def __init__(
        self,
        workspaces: dict[str, _Workspace],
        *,
        create_workspaces: dict[str, _Workspace] | None = None,
    ) -> None:
        self._workspaces = workspaces
        self._create_workspaces = create_workspaces or {}
        self.get_or_create_calls: list[dict[str, object]] = []

    async def get(self, workspace_id: str) -> _Workspace | None:
        return self._workspaces.get(workspace_id)

    async def get_or_create(self, **kwargs: object) -> _Workspace | None:
        self.get_or_create_calls.append(kwargs)
        workspace_id = kwargs["workspace_id"]
        workspace = self._workspaces.get(str(workspace_id))
        if workspace is None:
            workspace = self._create_workspaces.get(str(workspace_id))
            if workspace is not None:
                self._workspaces[str(workspace_id)] = workspace
        return workspace

    def active_workspace_ids(self) -> list[str]:
        return list(self._workspaces)


class _WorkspaceRow:
    def __init__(self, workspace_root: str, mcp_config_path: str | None = None) -> None:
        self.workspace_root = workspace_root
        self.mcp_config_path = mcp_config_path


class _WorkspaceStore:
    def __init__(self, rows: dict[str, _WorkspaceRow]) -> None:
        self._rows = rows

    async def get_required(self, workspace_id: str) -> _WorkspaceRow:
        if workspace_id not in self._rows:
            raise LookupError(workspace_id)
        return self._rows[workspace_id]


class _Settings:
    def __init__(self, *, api_gateway_url: str, resolved_data_dir: object) -> None:
        self.api_gateway_url = api_gateway_url
        self.resolved_data_dir = resolved_data_dir


class _ChatMetaStore:
    def __init__(self, data_root: object) -> None:
        self.data_root = data_root


class _Manager:
    def __init__(self, *, workspace_store: _WorkspaceStore, data_root: object) -> None:
        self.workspace_store = workspace_store
        self.settings = _Settings(
            api_gateway_url="http://gateway.test",
            resolved_data_dir=data_root,
        )
        self.chat_meta_store = _ChatMetaStore(data_root)


def _client(registry: _Registry, manager: _Manager | None = None) -> TestClient:
    app = FastAPI()
    if manager is not None:
        app.state.manager = manager
    app.include_router(router)
    app.dependency_overrides[get_workspace_registry] = lambda: registry
    return TestClient(app)


def test_mcp_app_resource_reads_from_active_workspace_server() -> None:
    server = _Server()
    registry = _Registry({"ws-1": _Workspace("ws-1", {"drawio": server})})

    with _client(registry) as client:
        response = client.get(
            "/api/mcp-apps/resource",
            params={
                "uri": "ui://drawio/editor",
                "server_id": "drawio",
                "workspace_id": "ws-1",
            },
        )

    assert response.status_code == 200
    assert response.json() == {
        "html": "<html><body>hello app</body></html>",
        "uri": "ui://drawio/editor",
        "server_id": "drawio",
        "workspace_id": "ws-1",
    }
    assert server.read_uris == ["ui://drawio/editor"]


def test_mcp_app_resource_can_search_active_workspaces_without_workspace_id() -> None:
    server = _Server()
    registry = _Registry(
        {
            "ws-empty": _Workspace("ws-empty", {}),
            "ws-2": _Workspace("ws-2", {"rich-text": server}),
        }
    )

    with _client(registry) as client:
        response = client.get(
            "/api/mcp-apps/resource",
            params={"uri": "ui://rich-text/doc", "server_id": "rich-text"},
        )

    assert response.status_code == 200
    assert response.json()["workspace_id"] == "ws-2"
    assert response.json()["html"] == "<html><body>hello app</body></html>"


def test_mcp_app_resource_warms_registered_workspace_when_not_cached(tmp_path) -> None:
    server = _Server()
    workspace = _Workspace("ws-cold", {"drawio": server})
    registry = _Registry({}, create_workspaces={"ws-cold": workspace})
    manager = _Manager(
        workspace_store=_WorkspaceStore({
            "ws-cold": _WorkspaceRow(str(tmp_path), str(tmp_path / "mcp.json")),
        }),
        data_root=tmp_path / "data",
    )

    with _client(registry, manager) as client:
        response = client.get(
            "/api/mcp-apps/resource",
            params={
                "uri": "ui://drawio/editor",
                "server_id": "drawio",
                "workspace_id": "ws-cold",
            },
        )

    assert response.status_code == 200
    assert response.json()["workspace_id"] == "ws-cold"
    assert response.json()["html"] == "<html><body>hello app</body></html>"
    assert len(registry.get_or_create_calls) == 1
    call = registry.get_or_create_calls[0]
    assert call["workspace_id"] == "ws-cold"
    assert str(call["workspace_root"]) == str(tmp_path)
    assert str(call["mcp_config_path"]) == str(tmp_path / "mcp.json")
    assert str(call["user_data_dir"]) == str(tmp_path / "data")


def test_mcp_app_resource_accepts_pydantic_ai_direct_string() -> None:
    server = _Server(result="<html><body>direct app</body></html>")
    registry = _Registry({"ws-1": _Workspace("ws-1", {"excalidraw-app-demo": server})})

    with _client(registry) as client:
        response = client.get(
            "/api/mcp-apps/resource",
            params={
                "uri": "ui://excalidraw/mcp-app.html",
                "server_id": "excalidraw-app-demo",
                "workspace_id": "ws-1",
            },
        )

    assert response.status_code == 200
    assert response.json()["html"] == "<html><body>direct app</body></html>"


def test_mcp_app_resource_accepts_binary_and_blob_contents() -> None:
    binary_server = _Server(result=[_BinaryResourceContent()])
    blob_server = _Server(result={"contents": [_BlobResourceContent()]})
    registry = _Registry(
        {
            "ws-1": _Workspace(
                "ws-1",
                {"binary": binary_server, "blob": blob_server},
            )
        }
    )

    with _client(registry) as client:
        binary_response = client.get(
            "/api/mcp-apps/resource",
            params={
                "uri": "ui://binary/app.html",
                "server_id": "binary",
                "workspace_id": "ws-1",
            },
        )
        blob_response = client.get(
            "/api/mcp-apps/resource",
            params={
                "uri": "ui://blob/app.html",
                "server_id": "blob",
                "workspace_id": "ws-1",
            },
        )

    assert binary_response.status_code == 200
    assert binary_response.json()["html"] == "<html><body>binary app</body></html>"
    assert blob_response.status_code == 200
    assert blob_response.json()["html"] == "<html><body>blob app</body></html>"


def test_mcp_app_resource_falls_back_to_advertised_ui_resource() -> None:
    server = _Server(
        result={"contents": []},
        resources=[
            _AdvertisedResource("ui://unrelated/mcp-app.html"),
            _AdvertisedResource("ui://excalidraw/index.html"),
        ],
        results_by_uri={
            "ui://excalidraw/index.html": "<html><body>fallback app</body></html>",
        },
    )
    registry = _Registry({"ws-1": _Workspace("ws-1", {"excalidraw-app-demo": server})})

    with _client(registry) as client:
        response = client.get(
            "/api/mcp-apps/resource",
            params={
                "uri": "ui://excalidraw/mcp-app.html",
                "server_id": "excalidraw-app-demo",
                "workspace_id": "ws-1",
            },
        )

    assert response.status_code == 200
    assert response.json()["html"] == "<html><body>fallback app</body></html>"
    assert response.json()["uri"] == "ui://excalidraw/index.html"
    assert server.list_resource_calls == 1
    assert server.read_uris == [
        "ui://excalidraw/mcp-app.html",
        "ui://excalidraw/index.html",
    ]


def test_mcp_app_resource_rejects_non_ui_uri() -> None:
    registry = _Registry({"ws-1": _Workspace("ws-1", {"drawio": _Server()})})

    with _client(registry) as client:
        response = client.get(
            "/api/mcp-apps/resource",
            params={"uri": "https://example.test/app", "server_id": "drawio"},
        )

    assert response.status_code == 400


def test_mcp_app_tool_call_proxies_to_workspace_server() -> None:
    server = _Server()
    server.tool_result = {"created": True, "id": "shape-1"}
    registry = _Registry({"ws-1": _Workspace("ws-1", {"excalidraw-app-demo": server})})

    with _client(registry) as client:
        response = client.post(
            "/api/mcp-apps/tool-call",
            json={
                "server_id": "excalidraw-app-demo",
                "tool_name": "update_excalidraw",
                "arguments": {"id": "shape-1"},
                "workspace_id": "ws-1",
                "chat_id": "chat-1",
            },
        )

    assert response.status_code == 200
    assert response.json() == {
        "content": [
            {"type": "text", "text": '{"created": true, "id": "shape-1"}'},
        ],
        "structuredContent": {"created": True, "id": "shape-1"},
    }
    assert server.tool_calls == [
        ("update_excalidraw", {"id": "shape-1"}, {"chat_id": "chat-1"}),
    ]


def test_mcp_app_tool_call_preserves_raw_call_tool_result() -> None:
    server = _Server()
    server.tool_result = {
        "content": [{"type": "text", "text": "done"}],
        "structuredContent": {"ok": True},
    }
    registry = _Registry({"ws-1": _Workspace("ws-1", {"drawio": server})})

    with _client(registry) as client:
        response = client.post(
            "/api/mcp-apps/tool-call",
            json={
                "server_id": "drawio",
                "tool_name": "save",
                "arguments": {},
                "workspace_id": "ws-1",
            },
        )

    assert response.status_code == 200
    assert response.json() == {
        "content": [{"type": "text", "text": "done"}],
        "structuredContent": {"ok": True},
    }


def test_mcp_app_resource_returns_404_for_unknown_server() -> None:
    registry = _Registry({"ws-1": _Workspace("ws-1", {})})

    with _client(registry) as client:
        response = client.get(
            "/api/mcp-apps/resource",
            params={"uri": "ui://drawio/editor", "server_id": "drawio"},
        )

    assert response.status_code == 404
