"""Runtime bot directory loading; schemas are shared with the admin catalog."""

from __future__ import annotations

import asyncio
from pathlib import Path

from cairnly_sdk.bots import (  # noqa: F401 - preserve the Runtime schema import path
    A2ABot,
    BotDefinition,
    BotsConfig,
    ChatCompletionsBot,
    ConfiguredBot,
)

from local_runtime.settings import RuntimeSettings

_MAX_CONFIG_BYTES = 256 * 1024


class BotsConfigError(Exception):
    """Safe error: never expose the contents of a malformed configuration."""

    def __init__(
        self, message: str, *, status: int = 500, code: str = "bots_config_invalid"
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


def _load_config(settings: RuntimeSettings) -> BotsConfig:
    path = settings.bots_config_path or settings.resolved_data_dir / "bots.json"
    try:
        try:
            stream = path.expanduser().open("rb")
        except FileNotFoundError:
            if settings.bots_config_path is not None:
                raise
            stream = Path(__file__).with_name("bots.json").open("rb")
        with stream:
            contents = stream.read(_MAX_CONFIG_BYTES + 1)
        if len(contents) > _MAX_CONFIG_BYTES:
            raise ValueError("Bot configuration is too large")
        return BotsConfig.model_validate_json(contents)
    except (OSError, ValueError):
        raise BotsConfigError(
            "Bots configuration is invalid or unreadable. Check bots.json."
        ) from None


async def load_bots_config(settings: RuntimeSettings) -> BotsConfig:
    # Re-read on each request so Refresh applies edits without restarting Cairnly.
    return await asyncio.to_thread(_load_config, settings)
