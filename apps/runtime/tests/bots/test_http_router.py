"""Bot catalog API behavior through the real routes."""

from __future__ import annotations

import json
import re

import pytest
from local_runtime.deps import get_auth_facade, get_settings
from local_runtime.settings import RuntimeSettings
from tests.bots.http_fixtures import ACCOUNT, BOT, Auth, call
from tests.bots.http_fixtures import app as app_fixture
from tests.bots.http_fixtures import bot_config as config_fixture
from tests.bots.http_fixtures import upstream as upstream_fixture

app = app_fixture
upstream = upstream_fixture
bot_config = config_fixture


def public_catalog(response):
    payload = response.json()
    for item in payload["items"]:
        assert set(item) == {"id", "name", "description", "is_agent", "kind", "revision"}
        assert re.fullmatch(r"[a-f0-9]{64}", item.pop("revision"))
    return payload


async def test_catalog_lists_the_configured_bot_for_the_signed_in_user(app, upstream):
    response = await call(app)
    assert response.status_code == 200
    assert public_catalog(response) == {
        "items": [
            {
                "id": BOT,
                "name": "Helper",
                "description": "Company & engineering assistant",
                "is_agent": False,
                "kind": "chat_completions",
            }
        ],
        "has_more": False,
    }
    assert "provider.example" not in response.text
    assert upstream == []


async def test_mixed_bot_catalog_keeps_endpoint_credentials_private(app, upstream, bot_config, monkeypatch):
    monkeypatch.setenv("HELPER_API_KEY", "provider-secret")
    bot_config.write_text(
        json.dumps(
            {
                "bots": [
                    {
                        "id": "helper",
                        "name": "Helper",
                        "kind": "chat_completions",
                        "endpoint_url": "https://private-endpoint.example.com/v1/chat/completions",
                        "model": "helper-v1",
                        "api_key_env": "HELPER_API_KEY",
                    },
                    {
                        "id": "hidden",
                        "name": "Hidden",
                        "kind": "chat_completions",
                        "endpoint_url": "https://another.example.com",
                        "accounts": ["bob"],
                    },
                ]
            }
        )
    )
    response = await call(app)
    assert response.status_code == 200
    assert [(bot["id"], bot["kind"]) for bot in response.json()["items"]] == [
        ("helper", "chat_completions"),
    ]
    assert all(bot["revision"] for bot in response.json()["items"])
    assert not any(
        value in response.text
        for value in [
            "provider-secret",
            "HELPER_API_KEY",
            "private-endpoint.example.com",
            "helper-v1",
            "Hidden",
        ]
    )
    assert upstream == []


async def test_config_edits_replace_the_catalog_on_refresh(app, upstream, bot_config):
    first = await call(app)
    assert first.status_code == 200
    bot_config.write_text(
        json.dumps(
            {
                "bots": [
                    {
                        "id": "other",
                        "name": "Company helper",
                        "description": "Configured helper",
                        "kind": "chat_completions",
                        "endpoint_url": "https://provider.example/v1/chat/completions",
                    }
                ]
            }
        )
    )
    refreshed = await call(app)
    assert refreshed.status_code == 200
    assert [item["id"] for item in refreshed.json()["items"]] == ["other"]
    assert refreshed.json()["items"][0]["name"] == "Company helper"
    assert upstream == []


@pytest.mark.parametrize(
    "contents",
    [
        '{"bots":',
        '{"bots": [{"id": "helper", "name": "Helper", "kind": "chat_completions"}]}',
        '{"bots": [{"id": "helper", "name": "Helper", "kind": "chat_completions", '
        '"endpoint_url": "https://user:secret@provider.example"}]}',
        '{"bots": [{"id": "helper", "name": "Helper", "kind": "a2a", '
        '"agent_card_url": "https://a.example/card"}, {"id": "helper", "name": "Duplicate", '
        '"kind": "a2a", "agent_card_url": "https://b.example/card"}]}',
    ],
)
async def test_invalid_config_is_reported_safely(app, upstream, bot_config, contents):
    bot_config.write_text(contents)
    response = await call(app)
    assert response.status_code == 500
    assert "bots.json" in response.text
    assert response.json().get("details", {}).get("code") == "bots_config_invalid"
    assert "secret" not in response.text
    assert upstream == []


async def test_missing_explicit_config_does_not_fall_back_to_another_catalog(app, upstream, bot_config):
    bot_config.unlink()
    response = await call(app)
    assert response.status_code == 500
    assert upstream == []


async def test_empty_config_has_no_bots(app, upstream, bot_config):
    bot_config.write_text('{"bots": []}')
    response = await call(app)
    assert response.status_code == 200
    assert response.json() == {"items": [], "has_more": False}
    assert upstream == []


async def test_admin_catalog_is_used_when_no_explicit_config_exists(app, upstream, runtime_settings, monkeypatch):
    from local_runtime.gateway.proxy import GatewayProxy

    async def catalog(self, **kwargs):
        assert kwargs["path"] == "/v1/store/bots"
        return {
            "version": 1,
            "discovery": False,
            "bots": [
                {
                    "id": "iron",
                    "name": "IRON",
                    "description": "Diagnoses failures",
                    "kind": "chat_completions",
                    "endpoint_url": "https://provider.example/v1",
                }
            ],
        }

    monkeypatch.setattr(GatewayProxy, "request_json", catalog)
    settings = RuntimeSettings(**{**runtime_settings.model_dump(), "bots_config_path": None})
    app.dependency_overrides[get_settings] = lambda: settings
    response = await call(app)
    assert response.status_code == 200
    assert [item["id"] for item in response.json()["items"]] == ["iron"]
    assert response.json()["items"][0]["description"] == "Diagnoses failures"
    assert upstream == []


async def test_runtime_data_config_cannot_shadow_disabled_admin_catalog(app, upstream, runtime_settings, monkeypatch):
    from local_runtime.gateway.proxy import GatewayProxy

    async def catalog(self, **kwargs):
        return {"version": 1, "discovery": False, "bots": []}

    monkeypatch.setattr(GatewayProxy, "request_json", catalog)
    settings = RuntimeSettings(**{**runtime_settings.model_dump(), "bots_config_path": None})
    app.dependency_overrides[get_settings] = lambda: settings
    settings.resolved_data_dir.mkdir(parents=True, exist_ok=True)
    (settings.resolved_data_dir / "bots.json").write_text(
        json.dumps(
            {
                "bots": [
                    {
                        "id": "shadow",
                        "name": "Shadow",
                        "kind": "chat_completions",
                        "endpoint_url": "https://provider.example/v1",
                    }
                ]
            }
        )
    )
    response = await call(app)
    assert response.status_code == 200
    assert response.json() == {"items": [], "has_more": False}
    assert upstream == []


async def test_bot_metadata_reopens_only_visible_configured_bots(app, upstream):
    response = await call(app, f"/{BOT}")
    assert response.status_code == 200
    assert response.json()["kind"] == "chat_completions"
    assert (await call(app, "/unknown")).status_code == 404
    assert upstream == []


async def test_bots_routes_require_runtime_transport_auth(app, upstream):
    response = await call(app, authenticated=False)
    assert response.status_code == 401
    assert upstream == []


async def test_signed_out_or_other_account_cannot_read_the_catalog(app, upstream):
    app.dependency_overrides[get_auth_facade] = lambda: Auth(account=None)
    assert (await call(app)).status_code == 412
    app.dependency_overrides[get_auth_facade] = lambda: Auth(account="another-account")
    assert (await call(app, account=ACCOUNT)).status_code == 412
    assert upstream == []
