from types import SimpleNamespace

import pytest
from local_runtime.bots.catalog import load_bot_catalog
from local_runtime.bots.config import BotsConfigError


class Auth:
    current = True

    async def authenticated_account_is_current(self, account):
        return self.current and account.user_id == "alice"


class Gateway:
    calls = 0
    after = None
    payload = {
        "version": 1,
        "discovery": False,
        "bots": [
            {
                "id": "iron",
                "kind": "chat_completions",
                "name": "IRON",
                "description": "Finds job failures",
                "endpoint_url": "https://provider.example/v1/chat/completions",
            },
        ],
    }

    async def request_json(self, **kwargs):
        assert kwargs["path"] == "/v1/store/bots"
        assert kwargs["method"] == "GET"
        self.calls += 1
        if self.after:
            self.after()
        return self.payload


@pytest.fixture
def account():
    return SimpleNamespace(user_id="alice", generation=1)


async def test_default_catalog_uses_admin_definitions_and_rereads_disabled_bots(
    runtime_settings, account
):
    gateway = Gateway()
    config = await load_bot_catalog(runtime_settings, Auth(), account, gateway=gateway)
    assert config.find("iron", "alice").description == "Finds job failures"
    gateway.payload = {"version": 1, "discovery": False, "bots": []}
    assert (await load_bot_catalog(runtime_settings, Auth(), account, gateway=gateway)).find(
        "iron", "alice"
    ) is None
    assert gateway.calls == 2


async def test_explicit_local_override_is_the_only_file_override(
    runtime_settings, tmp_path, account
):
    runtime_settings.resolved_data_dir.mkdir(parents=True, exist_ok=True)
    legacy = runtime_settings.resolved_data_dir / "bots.json"
    legacy.write_text('{"bots": []}')
    gateway = Gateway()
    assert (await load_bot_catalog(runtime_settings, Auth(), account, gateway=gateway)).find(
        "iron", "alice"
    )
    runtime_settings.bots_config_path = legacy
    assert (await load_bot_catalog(runtime_settings, Auth(), account, gateway=gateway)).bots == []
    assert gateway.calls == 1


async def test_catalog_does_not_return_another_login_generations_configuration(
    runtime_settings, account
):
    auth = Auth()
    gateway = Gateway()
    gateway.after = lambda: setattr(auth, "current", False)
    with pytest.raises(BotsConfigError) as caught:
        await load_bot_catalog(runtime_settings, auth, account, gateway=gateway)
    assert caught.value.status == 409


async def test_invalid_admin_catalog_cannot_enable_discovery_or_leak_payload(
    runtime_settings, account
):
    gateway = Gateway()
    gateway.payload = {"discovery": True, "bots": []}
    with pytest.raises(BotsConfigError):
        await load_bot_catalog(runtime_settings, Auth(), account, gateway=gateway)
    gateway.payload = {"bots": [{"id": "private-secret"}]}
    with pytest.raises(BotsConfigError) as caught:
        await load_bot_catalog(runtime_settings, Auth(), account, gateway=gateway)
    assert "private-secret" not in str(caught.value)


async def test_catalog_failure_never_silently_falls_back_to_local_bots(runtime_settings, account):
    class Down(Gateway):
        async def request_json(self, **kwargs):
            raise RuntimeError("private-provider-details")

    with pytest.raises(BotsConfigError) as caught:
        await load_bot_catalog(runtime_settings, Auth(), account, gateway=Down())
    assert caught.value.status == 503
    assert "private-provider-details" not in str(caught.value)


async def test_admin_directory_does_not_inherit_the_legacy_file_entry_limit(
    runtime_settings, account
):
    gateway = Gateway()
    gateway.payload = {
        "bots": [
            {
                "id": f"helper-{index}",
                "name": f"Helper {index}",
                "kind": "chat_completions",
                "endpoint_url": "https://provider.example/v1/chat/completions",
            }
            for index in range(250)
        ]
    }
    config = await load_bot_catalog(runtime_settings, Auth(), account, gateway=gateway)
    assert len(config.bots) == 250
    assert config.find("helper-249", "alice").name == "Helper 249"


