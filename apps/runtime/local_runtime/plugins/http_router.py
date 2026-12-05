"""What plugins are installed, and what is wrong with any that don't work."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter
from pydantic import BaseModel

from local_runtime.deps import SessionManagerDep

router = APIRouter(prefix="/api/plugins", tags=["plugins"])


class InstalledPlugin(BaseModel):
    name: str
    distribution: str | None
    # Ships with the runtime rather than as a package.
    builtin: bool
    provides: list[str]
    requires: list[str]
    running: bool


class PluginStatus(BaseModel):
    plugins: list[InstalledPlugin]
    # Built in or installed, but listed in ``disabled`` in config.toml.
    disabled: list[str]
    # Capabilities config.toml names.
    capabilities: list[str]
    # Plugin name or capability spec -> why it, or part of it, is left out.
    problems: dict[str, str]


@router.get("", response_model=PluginStatus, operation_id="get_plugin_status")
async def get_plugin_status(manager: SessionManagerDep) -> PluginStatus:
    return PluginStatus.model_validate(await asyncio.to_thread(manager.plugins.status))
