"""Account-scoped bot connections owned by this Runtime, separate from Admin."""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any

from filelock import FileLock, Timeout
from pydantic import BaseModel, ConfigDict, Field

from local_runtime.bots.config import A2ABot, BotsConfigError
from local_runtime.bots.errors import BotError
from local_runtime.persistence.files.jsonl import replace_jsonl_dicts
from local_runtime.settings import RuntimeSettings

_MAX_PERSONAL_BYTES = 4 * 1024 * 1024


class PersonalA2ABot(A2ABot):
    def public_metadata(self) -> dict[str, Any]:
        return {**super().public_metadata(), "source": "personal"}


PersonalBot = PersonalA2ABot


class PersonalBots(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bots: list[PersonalBot] = Field(default_factory=list, max_length=100)


class PersonalBotsStore:
    def __init__(self, settings: RuntimeSettings, account_id: str) -> None:
        owner = hashlib.sha256(account_id.encode()).hexdigest()
        self.path = settings.resolved_data_dir / "personal-bots" / f"{owner}.json"
        self.account_id = account_id

    def _load(self) -> list[PersonalBot]:
        try:
            with self.path.open("rb") as stream:
                contents = stream.read(_MAX_PERSONAL_BYTES + 1)
            if len(contents) > _MAX_PERSONAL_BYTES:
                raise ValueError("Too large")
            raw = json.loads(contents)
            if isinstance(raw, dict) and isinstance(raw.get("bots"), list):
                # Only A2A personal bots are supported; skip retired kinds a
                # previous version saved.
                raw["bots"] = [
                    item
                    for item in raw["bots"]
                    if not (isinstance(item, dict) and item.get("kind", "a2a") != "a2a")
                ]
            bots = PersonalBots.model_validate(raw).bots
            if any(bot.accounts != [self.account_id] or bot.api_key_env for bot in bots):
                raise ValueError("Invalid owner or credential reference")
            if len({bot.id for bot in bots}) != len(bots):
                raise ValueError("Duplicate IDs")
            return bots
        except FileNotFoundError:
            return []
        except (OSError, ValueError):
            raise BotsConfigError("Your personal bot settings could not be read.") from None

    async def load(self) -> list[PersonalBot]:
        return await asyncio.to_thread(self._load)

    async def add(self, bot: PersonalBot) -> None:
        await asyncio.to_thread(self._change, bot, None)

    async def remove(self, bot_id: str) -> None:
        await asyncio.to_thread(self._change, None, bot_id)

    def _change(self, bot: PersonalBot | None, remove_id: str | None) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with FileLock(str(self.path) + ".lock", timeout=10):
                bots = self._load()
                if bot is not None:
                    if any(item.agent_card_url == bot.agent_card_url for item in bots):
                        raise BotError(
                            409, "bots_personal_duplicate", "This agent is already added."
                        )
                    if len(bots) >= 100:
                        raise BotError(
                            409,
                            "bots_personal_limit",
                            "Remove a personal bot before adding another.",
                        )
                    bots.append(bot)
                else:
                    remaining = [item for item in bots if item.id != remove_id]
                    if len(remaining) == len(bots):
                        raise BotError(404, "bots_unavailable", "This personal bot is unavailable.")
                    bots = remaining
                replace_jsonl_dicts(self.path, [PersonalBots(bots=bots).model_dump(mode="json")])
        except (OSError, Timeout):
            raise BotError(
                503, "bots_storage_unavailable", "Could not save personal bot settings."
            ) from None
