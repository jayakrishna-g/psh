from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient
from local_runtime.deps import get_settings
from local_runtime.profile.http_router import router
from local_runtime.settings import RuntimeSettings


def _client(settings: RuntimeSettings) -> TestClient:
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_settings] = lambda: settings
    return TestClient(app)


def test_a_new_install_has_a_profile_without_any_account(runtime_settings: RuntimeSettings) -> None:
    response = _client(runtime_settings).get("/api/profile")

    assert response.status_code == 200
    assert response.json() == {
        "id": "test-user",
        "display_name": "test-user",
        "email": None,
        "avatar_url": None,
    }


def test_profile_edits_persist_and_never_change_the_owner_id(runtime_settings: RuntimeSettings) -> None:
    client = _client(runtime_settings)

    updated = client.patch("/api/profile", json={"display_name": "  Ada  ", "avatar_url": "file:///a.png"})
    reread = _client(runtime_settings).get("/api/profile")

    assert updated.status_code == 200
    assert reread.json() == {
        "id": "test-user",
        "display_name": "Ada",
        "email": None,
        "avatar_url": "file:///a.png",
    }


def test_clearing_the_display_name_falls_back_to_the_owner_id(runtime_settings: RuntimeSettings) -> None:
    client = _client(runtime_settings)
    client.patch("/api/profile", json={"display_name": "Ada"})

    cleared = client.patch("/api/profile", json={"display_name": ""})

    assert cleared.json()["display_name"] == "test-user"


def test_an_unreadable_profile_file_does_not_break_the_app(runtime_settings: RuntimeSettings) -> None:
    from local_runtime.profile.local import profile_path

    path = profile_path(runtime_settings)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")

    response = _client(runtime_settings).get("/api/profile")

    assert response.status_code == 200
    assert response.json()["display_name"] == "test-user"
