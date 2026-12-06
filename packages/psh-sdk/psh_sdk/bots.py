"""Shared bot catalog definitions; credentials remain Runtime-owned references."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Annotated, Any, Literal, Self
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

BotKey = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$")]
BotName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
AccountId = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class BotDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    id: BotKey
    name: BotName
    description: str = Field(default="", max_length=2000)
    is_agent: bool = False
    accounts: list[AccountId] = Field(default_factory=list, max_length=200)

    def visible_to(self, account_id: str) -> bool:
        return not self.accounts or account_id in self.accounts

    @property
    def revision(self) -> str:
        return hashlib.sha256(json.dumps(self.model_dump(), sort_keys=True).encode()).hexdigest()

    def public_metadata(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "is_agent": self.is_agent,
            "kind": self.kind,
            "revision": self.revision,
        }


class ChatCompletionsBot(BotDefinition):
    kind: Literal["chat_completions"]
    endpoint_url: str = Field(min_length=1, max_length=4096)
    model: BotName | None = None
    api_key_env: (
        Annotated[str, StringConstraints(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,199}$")] | None
    ) = None
    system_prompt: str = Field(default="", max_length=20000)
    context_turns: int = Field(default=20, ge=1, le=100)
    timeout_seconds: int = Field(default=120, ge=5, le=300)

    @field_validator("endpoint_url")
    @classmethod
    def validate_endpoint(cls, value: str) -> str:
        parsed = urlsplit(value)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.fragment
            or re.search(r"[\x00-\x20]", value)
        ):
            raise ValueError(
                "A bot endpoint must be an absolute HTTP(S) URL without embedded credentials or a fragment"
            )
        _ = parsed.port
        return value

    @property
    def conversation_key(self) -> str:
        # Credential rotation preserves history; replacing its reference or
        # target/model/prompt cannot send a prior bot's context to a new bot.
        identity = (self.endpoint_url, self.model, self.api_key_env, self.system_prompt)
        return hashlib.sha256(json.dumps(identity).encode()).hexdigest()


class A2ABot(BotDefinition):
    """An A2A 1.0 agent discovered through its administrator-approved card."""

    kind: Literal["a2a"]
    is_agent: bool = True
    agent_card_url: str = Field(min_length=1, max_length=4096)
    api_key_env: (
        Annotated[str, StringConstraints(pattern=r"^[A-Za-z_][A-Za-z0-9_]{0,199}$")] | None
    ) = None
    timeout_seconds: int = Field(default=120, ge=5, le=300)

    @field_validator("agent_card_url")
    @classmethod
    def validate_card_url(cls, value: str) -> str:
        return ChatCompletionsBot.validate_endpoint(value)

    @property
    def conversation_key(self) -> str:
        return hashlib.sha256(
            json.dumps(("a2a", self.agent_card_url, self.api_key_env)).encode()
        ).hexdigest()


ConfiguredBot = Annotated[ChatCompletionsBot | A2ABot, Field(discriminator="kind")]


class BotsConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    version: Literal[1] = 1
    discovery: bool = False
    bots: list[ConfiguredBot]

    @model_validator(mode="after")
    def validate_ids(self) -> Self:
        if len({bot.id for bot in self.bots}) != len(self.bots):
            raise ValueError("Bot IDs must be unique")
        return self

    def find(self, bot_id: str, account_id: str) -> ConfiguredBot | None:
        return next(
            (bot for bot in self.bots if bot.id == bot_id and bot.visible_to(account_id)), None
        )


class BotCatalogWrite(BaseModel):
    """An administrator's full replacement of a catalog entry."""

    model_config = ConfigDict(extra="forbid", strict=True)

    bot: ConfiguredBot
    enabled: bool = True
    expected_revision: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")] | None = None

    @model_validator(mode="after")
    def require_purpose(self) -> Self:
        if not self.bot.description.strip():
            raise ValueError("Describe what this bot does")
        return self
