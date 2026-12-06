import json
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from local_runtime.deps import get_settings, get_workspace_store
from local_runtime.persistence.sql.workspace_store import WorkspaceStore
from local_runtime.workspace.http_router import router
from local_runtime.workspace.project_settings import (
    MAX_SETTINGS_BYTES,
    import_project_settings,
    merge_project_settings,
    project_settings_path,
    read_project_settings,
)

APPEARANCE = {"icon": "rocket", "color": "blue"}


def test_settings_live_beside_the_workspace_chats_and_merge_by_key(tmp_path):
    path = project_settings_path(tmp_path, "ws_1")
    assert path == tmp_path / "workspaces" / "ws_1" / "settings.json"
    assert read_project_settings(tmp_path, "ws_1") == {}

    stored = merge_project_settings(tmp_path, "ws_1", {"label": "cairnly", "appearance": APPEARANCE})
    assert stored == {"label": "cairnly", "appearance": APPEARANCE, "version": 1}
    assert json.loads(path.read_text()) == stored

    # A later writer's key never drops an earlier one's; null removes a key.
    merge_project_settings(tmp_path, "ws_1", {"context": {"notes": "monorepo"}, "version": 99})
    merge_project_settings(tmp_path, "ws_1", {"label": None})
    assert read_project_settings(tmp_path, "ws_1") == {
        "appearance": APPEARANCE,
        "context": {"notes": "monorepo"},
        "version": 1,
    }
    assert not list(path.parent.glob(".settings.*")), "no temp files left behind"


def test_oversized_or_unreadable_settings_never_corrupt_the_file(tmp_path):
    merge_project_settings(tmp_path, "ws_1", {"label": "cairnly"})
    with pytest.raises(ValueError, match="too large"):
        merge_project_settings(tmp_path, "ws_1", {"blob": "x" * MAX_SETTINGS_BYTES})
    assert read_project_settings(tmp_path, "ws_1")["label"] == "cairnly"

    project_settings_path(tmp_path, "ws_1").write_text("{not json")
    assert read_project_settings(tmp_path, "ws_1") == {}
    assert merge_project_settings(tmp_path, "ws_1", {"label": "again"})["label"] == "again"


def test_a_worktree_imports_its_source_settings_but_keeps_its_own_name(tmp_path):
    merge_project_settings(
        tmp_path, "source", {"label": "cairnly", "appearance": APPEARANCE, "context": {"x": 1}}
    )
    assert import_project_settings(tmp_path, "source", "tree") is True
    assert read_project_settings(tmp_path, "tree") == {
        "appearance": APPEARANCE,
        "context": {"x": 1},
        "version": 1,
    }
    # A reopened registration keeps what it has.
    merge_project_settings(tmp_path, "tree", {"appearance": {"icon": "bug"}})
    assert import_project_settings(tmp_path, "source", "tree") is False
    assert read_project_settings(tmp_path, "tree")["appearance"] == {"icon": "bug"}
    assert import_project_settings(tmp_path, "missing", "other") is False
    assert not project_settings_path(tmp_path, "other").exists()


@pytest.mark.asyncio
async def test_settings_routes_read_and_merge(tmp_session_factory, tmp_path):
    store = WorkspaceStore(tmp_session_factory)
    workspace = await store.upsert(str(tmp_path / "project"))
    app = FastAPI()
    app.dependency_overrides[get_workspace_store] = lambda: store
    app.dependency_overrides[get_settings] = lambda: SimpleNamespace(resolved_data_dir=tmp_path / "data")
    app.include_router(router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://runtime.test") as client:
        prefix = f"/api/workspaces/{workspace.id}/settings"
        assert (await client.get(prefix)).json() == {}
        updated = await client.patch(prefix, json={"appearance": APPEARANCE})
        assert updated.status_code == 200
        assert updated.json() == {"appearance": APPEARANCE, "version": 1}
        assert (await client.get(prefix)).json() == {"appearance": APPEARANCE, "version": 1}
        too_large = await client.patch(prefix, json={"blob": "x" * MAX_SETTINGS_BYTES})
        assert too_large.status_code == 413
        assert (await client.get("/api/workspaces/ws_missing/settings")).status_code == 404
        assert (await client.patch("/api/workspaces/ws_missing/settings", json={})).status_code == 404
