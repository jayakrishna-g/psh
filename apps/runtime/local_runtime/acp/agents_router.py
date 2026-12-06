"""Settings › Agents: the official ACP registry and the agents set up on this runtime.

Every route is behind the runtime's bearer token, like the rest of Settings:
these are the only API calls that can name a command to run, and they come
from the user configuring their own machine, never from a chat.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.catalog import distribution_kind
from local_runtime.acp.installer import AgentInstallError, runner_missing
from local_runtime.acp.library import AGENT_ID_PATTERN, AgentLibrary, AgentSetting
from local_runtime.acp.registry import AgentCheck, HarnessEntry, HarnessRegistry
from local_runtime.deps import SessionManagerDep

router = APIRouter(prefix="/api/acp", tags=["execution"])


class RegistryAgentView(BaseModel):
    id: str
    name: str
    version: str
    description: str
    icon: str | None = None
    website: str | None = None
    authors: list[str] = []
    license: str | None = None
    distribution: str | None = None
    # Whether this computer can install it (npm / uv present, a build for it).
    installable: bool
    reason: str | None = None
    # Already set up in Settings › Agents.
    added: bool


class AgentInput(BaseModel):
    source: Literal["runtime", "registry", "local", "native"]
    agent_id: str | None = None
    label: str | None = Field(default=None, max_length=80)
    command: str | None = Field(default=None, max_length=1024)
    args: list[str] = Field(default_factory=list, max_length=64)
    env: dict[str, str] = Field(default_factory=dict, max_length=64)
    enabled: bool = True


def _library(harnesses: HarnessRegistry) -> AgentLibrary:
    if harnesses.library is None:
        raise HTTPException(status_code=503, detail="Agents cannot be configured on this runtime")
    return harnesses.library


def _entry(harnesses: HarnessRegistry, identifier: str) -> HarnessEntry:
    entry = next((item for item in harnesses.entries() if item.id == identifier), None)
    if entry is None:
        raise HTTPException(status_code=404, detail="No such agent")
    return entry


@router.get("/registry", response_model=list[RegistryAgentView], operation_id="list_acp_registry")
async def list_registry(
    manager: SessionManagerDep, refresh: bool = Query(default=False)
) -> list[RegistryAgentView]:
    library = _library(manager.harnesses)
    try:
        agents = await library.catalog.agents(refresh=refresh)
    except RuntimeError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    added = {
        setting.agent_id for setting in library.settings().values() if setting.source == "registry"
    }
    # An agent the runtime's settings define under a registry id is that
    # agent already, so it is not offered a second time.
    added |= {entry.id for entry in manager.harnesses.entries() if entry.source == "runtime"}
    views = []
    for agent in agents:
        missing = runner_missing(agent)
        views.append(
            RegistryAgentView(
                id=agent.id,
                name=agent.name,
                version=agent.version,
                description=agent.description,
                icon=agent.icon,
                website=agent.website or agent.repository,
                authors=agent.authors,
                license=agent.license,
                distribution=distribution_kind(agent),
                installable=missing is None,
                reason=missing,
                added=agent.id in added,
            )
        )
    return views


@router.get("/agents", response_model=list[HarnessEntry], operation_id="list_acp_agents")
async def list_agents(manager: SessionManagerDep) -> list[HarnessEntry]:
    _library(manager.harnesses)
    return await asyncio.to_thread(manager.harnesses.entries)


@router.put("/agents/{identifier}", response_model=HarnessEntry, operation_id="put_acp_agent")
async def put_agent(identifier: str, body: AgentInput, manager: SessionManagerDep) -> HarnessEntry:
    harnesses = manager.harnesses
    library = _library(harnesses)
    if identifier == "cairnly" or not re.match(AGENT_ID_PATTERN, identifier):
        raise HTTPException(status_code=422, detail="Use lowercase letters, digits, - and _")
    configured = identifier in {
        entry.id for entry in harnesses.entries() if entry.source == "runtime"
    }
    if body.source == "runtime" and not configured:
        raise HTTPException(status_code=422, detail="Not an agent from the runtime's settings")
    if body.source == "native":
        # One of Cairnly's own agents, or a copy of one (another Claude with its
        # own binary) under a new identifier.
        copy = body.agent_id in harnesses.native and identifier not in harnesses.native
        if identifier not in harnesses.native and not copy:
            raise HTTPException(status_code=422, detail="Not an agent Cairnly runs itself")
    elif harnesses.is_native(identifier):
        raise HTTPException(status_code=422, detail="Native agents keep their own identifier")
    if body.source == "registry":
        try:
            agent = await library.catalog.agent(body.agent_id or "")
        except RuntimeError as error:
            raise HTTPException(status_code=502, detail=str(error)) from error
        if agent is None:
            raise HTTPException(status_code=404, detail="The ACP registry has no such agent")
    try:
        setting = AgentSetting.model_validate(body.model_dump())
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    adapter = harnesses.adapter_for(identifier, setting) if body.source == "native" else None
    if adapter is not None and adapter.account_env:
        # Another account's folder keeps its sign-in apart from the first: the
        # one the user chose, else one Cairnly keeps. Cairnly's own agents need neither.
        chosen = setting.env.get(adapter.account_env, "").strip()
        folder = os.path.expanduser(chosen) if chosen else None
        if folder is None and identifier not in harnesses.native:
            folder = str(library.account_dir(identifier))
        if folder is None:
            setting.env.pop(adapter.account_env, None)
        else:
            try:
                await asyncio.to_thread(Path(folder).mkdir, parents=True, exist_ok=True)
            except OSError as error:
                raise HTTPException(status_code=422, detail=str(error)) from error
            setting.env[adapter.account_env] = folder
    await asyncio.to_thread(library.put, identifier, setting)
    harnesses.forget(identifier)
    return _entry(harnesses, identifier)


@router.delete("/agents/{identifier}", status_code=204, operation_id="delete_acp_agent")
async def delete_agent(identifier: str, manager: SessionManagerDep) -> None:
    library = _library(manager.harnesses)
    await asyncio.to_thread(library.remove, identifier)
    # The folder Cairnly kept for an added account goes with it; one the user
    # chose is theirs and stays.
    await asyncio.to_thread(shutil.rmtree, library.account_dir(identifier), ignore_errors=True)
    manager.harnesses.forget(identifier)


@router.post(
    "/agents/{identifier}/install", response_model=HarnessEntry, operation_id="install_acp_agent"
)
async def install_agent(identifier: str, manager: SessionManagerDep) -> HarnessEntry:
    harnesses = manager.harnesses
    library = _library(harnesses)
    setting = library.settings().get(identifier)
    if setting is None or setting.source != "registry" or setting.agent_id is None:
        raise HTTPException(status_code=404, detail="Only registry agents are installed")
    agent = await library.catalog.agent(setting.agent_id)
    if agent is None:
        raise HTTPException(status_code=404, detail="The ACP registry has no such agent")
    try:
        await library.installer.install(agent)
    except AgentInstallError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except Exception as error:
        raise HTTPException(status_code=502, detail=describe_exception(error)) from error
    harnesses.forget(identifier)
    return _entry(harnesses, identifier)


@router.post(
    "/agents/{identifier}/check", response_model=AgentCheck, operation_id="check_acp_agent"
)
async def check_agent(
    identifier: str, manager: SessionManagerDep, workspace_id: str | None = None
) -> AgentCheck:
    """Start the agent and a session in the workspace (or home folder): ready, or why not."""
    if workspace_id:
        row = await manager.workspace_store.get_required(workspace_id)
        cwd = Path(row.cwd or row.workspace_root).resolve()
    else:
        cwd = Path.home().resolve()
    try:
        return await manager.harnesses.check(identifier, cwd=cwd)
    except ValueError as error:
        return AgentCheck(ready=False, error=str(error))


class SignInInput(BaseModel):
    method_id: str = Field(min_length=1, max_length=200)


@router.post(
    "/agents/{identifier}/sign-in", response_model=AgentCheck, operation_id="sign_in_acp_agent"
)
async def sign_in_agent(
    identifier: str, body: SignInInput, manager: SessionManagerDep, workspace_id: str | None = None
) -> AgentCheck:
    """Ask the agent to sign in with an ``agent`` method, then check it starts a session."""
    if workspace_id:
        row = await manager.workspace_store.get_required(workspace_id)
        cwd = Path(row.cwd or row.workspace_root).resolve()
    else:
        cwd = Path.home().resolve()
    try:
        result = await manager.harnesses.check(identifier, cwd=cwd, sign_in_with=body.method_id)
    except ValueError as error:
        return AgentCheck(ready=False, error=str(error))
    manager.harnesses.forget(identifier)
    return result
