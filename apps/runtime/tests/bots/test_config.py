"""Both bot transports are explicit, validated Runtime-owned targets."""

import pytest
from local_runtime.bots.config import BotsConfig
from pydantic import ValidationError


def test_endpoint_bots_can_use_a_server_default_model_and_have_account_visibility():
    config = BotsConfig.model_validate(
        {
            "bots": [
                {
                    "id": "private",
                    "name": "Private helper",
                    "kind": "chat_completions",
                    "endpoint_url": "http://127.0.0.1:8001/chat/completions",
                    "accounts": ["alice"],
                }
            ]
        }
    )
    assert config.find("private", "alice").model is None
    assert config.find("private", "bob") is None


@pytest.mark.parametrize(
    "fields",
    [
        {"kind": "unknown", "endpoint_url": "https://example.com"},
        {"kind": "chat_completions", "endpoint_url": "file:///tmp/provider"},
        {"kind": "chat_completions", "endpoint_url": "https://user:secret@example.com"},
        {"kind": "chat_completions", "endpoint_url": "https://example.com/endpoint#fragment"},
        {"kind": "chat_completions", "endpoint_url": "https://example.com\n"},
        {"kind": "chat_completions", "endpoint_url": "https://example.com:99999"},
        {"kind": "chat_completions", "endpoint_url": "https://example.com", "search_name": "IRON"},
        {
            "kind": "chat_completions",
            "endpoint_url": "https://example.com",
            "api_key": "inline-secret",
        },
        {
            "kind": "chat_completions",
            "endpoint_url": "https://example.com",
            "api_key_env": "API-KEY",
        },
    ],
)
def test_bot_config_rejects_conflicting_targets_unsafe_urls_and_inline_secrets(fields):
    with pytest.raises(ValidationError):
        BotsConfig.model_validate({"bots": [{"id": "helper", "name": "Helper", **fields}]})
