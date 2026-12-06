"""Runtime-owned Cairnly gateway preferences shared by all chats.

Stored at ``<data dir>/gateway-settings.json``, beside the model recovery
settings. An unreadable file keeps the defaults rather than stopping the
Runtime: these are switches for working around a misbehaving network path.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import structlog
from filelock import FileLock
from local_runtime.persistence.files.jsonl import replace_jsonl_dicts
from pydantic import BaseModel, ConfigDict, StrictBool, ValidationError

logger = structlog.get_logger(__name__)

SETTINGS_FILE = "gateway-settings.json"


class GatewaySettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Gzip large model requests when the gateway advertises support.
    request_compression: StrictBool = True
    # Send only the messages added since a recent request when the gateway
    # advertises support (it keeps recent request bodies for a few minutes).
    request_delta: StrictBool = True


class GatewaySettingsStore:
    def __init__(self, data_root: Path) -> None:
        self._path = data_root / SETTINGS_FILE

    def load(self) -> GatewaySettings:
        try:
            return GatewaySettings.model_validate_json(self._path.read_text())
        except FileNotFoundError:
            return GatewaySettings()
        except (OSError, ValidationError) as error:
            logger.warning("Ignoring unreadable gateway settings", path=str(self._path), error=str(error))
            return GatewaySettings()

    async def update(self, **changes: Any) -> GatewaySettings:
        def save() -> GatewaySettings:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            with FileLock(str(self._path) + ".lock", timeout=10):
                settings = GatewaySettings.model_validate({**self.load().model_dump(), **changes})
                replace_jsonl_dicts(self._path, [settings.model_dump(mode="json")])
                return settings

        return await asyncio.to_thread(save)
