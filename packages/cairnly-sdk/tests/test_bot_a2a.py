"""A2A targets remain configured by administrators, with Runtime-owned secrets."""

import pytest
from pydantic import ValidationError

from cairnly_sdk.bots import BotCatalogWrite, BotsConfig


def definition(**changes):
    return {
        "id": "research",
        "name": "Research agent",
        "description": "Investigates technical questions.",
        "kind": "a2a",
        "agent_card_url": "https://agents.example/research/.well-known/agent-card.json",
        "api_key_env": "RESEARCH_AGENT_TOKEN",
        **changes,
    }


def test_a2a_catalog_projects_metadata_without_connection_or_secret_references():
    entry = BotCatalogWrite(bot=definition())
    bot = BotsConfig(bots=[entry.bot]).find("research", "alice")
    assert bot.public_metadata() == {
        "id": "research", "name": "Research agent",
        "description": "Investigates technical questions.",
        "is_agent": True, "kind": "a2a", "revision": bot.revision,
    }
    assert bot.visible_to("alice")
    changed = BotCatalogWrite(bot=definition(agent_card_url="https://other.example/card.json"))
    assert changed.bot.conversation_key != bot.conversation_key


@pytest.mark.parametrize("changes", [
    {"agent_card_url": "https://user:secret@agents.example/card"},
    {"agent_card_url": "file:///etc/passwd"},
    {"agent_card_url": "https://agents.example/card#fragment"},
    {"api_key": "inline-secret"},
    {"api_key_env": "not an environment variable"},
])
def test_a2a_catalog_rejects_invalid_targets_and_inline_credentials(changes):
    with pytest.raises(ValidationError):
        BotCatalogWrite(bot=definition(**changes))
