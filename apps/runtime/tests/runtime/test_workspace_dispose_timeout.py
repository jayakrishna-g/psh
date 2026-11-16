"""Forced workspace removal reports a normal admission timeout envelope."""

import pytest
from fastapi.testclient import TestClient
from local_runtime.main import create_runtime_app

from tests.runtime import test_api as fixtures

_isolate_api_dependencies = fixtures._isolate_api_dependencies

def test_dispose_workspace_reports_turn_drain_timeout(
    runtime_settings,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        manager = app.other_asgi_app.state.manager
        registered = client.post("/api/workspaces", json={"workspace_root": str(tmp_path)})
        assert registered.status_code == 200, registered.text

        async def fail_quiescence(_workspace_id: str, *, force: bool = False, user_id: str | None = None) -> int:
            assert force is True
            assert user_id is not None
            raise TimeoutError("Timed out waiting for 1 active turn(s) to stop.")

        monkeypatch.setattr(manager, "quiesce_workspace", fail_quiescence)
        response = client.post(
            f"/api/workspaces/{registered.json()['workspace_id']}/dispose",
            json={"force": True},
        )

    assert response.status_code == 409
    assert response.json()["code"] == "conflict"
    assert "active turn" in response.json()["message"]
