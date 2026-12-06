"""Space-local harness availability without exposing executable configuration."""

import json
from pathlib import Path

from fastapi import APIRouter, HTTPException
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.external import ExternalChatAgent
from local_runtime.acp.options import HarnessCommand, HarnessOption, pending_changes
from local_runtime.acp.registry import HarnessDescriptor
from local_runtime.deps import SessionManagerDep

router = APIRouter(prefix="/api", tags=["execution"])


@router.get(
    "/execution-harnesses",
    response_model=list[HarnessDescriptor],
    operation_id="list_execution_harnesses",
)
async def list_execution_harnesses(manager: SessionManagerDep) -> list[HarnessDescriptor]:
    return manager.harnesses.list()


@router.get(
    "/execution-harnesses/{harness_id}/options",
    response_model=list[HarnessOption],
    operation_id="list_execution_harness_options",
)
async def list_execution_harness_options(
    harness_id: str,
    manager: SessionManagerDep,
    workspace_id: str | None = None,
    chat_id: str | None = None,
    picks: str | None = None,
) -> list[HarnessOption]:
    """A harness's own settings (model, mode, effort) with their current values.

    ``picks`` is the chat's ``harness_options`` as JSON: what the agent offers
    can depend on them. A chat whose live session already has them answers
    from it; otherwise a probe session does, in the workspace's folder (the
    home folder for a chat with no project yet).
    """
    try:
        chosen = json.loads(picks) if picks else {}
    except ValueError as error:
        raise HTTPException(status_code=422, detail="picks must be a JSON object") from error
    if not isinstance(chosen, dict):
        raise HTTPException(status_code=422, detail="picks must be a JSON object")
    chosen = {key: value for key, value in chosen.items() if isinstance(value, (str, bool))}
    live = manager.chat_agents.get(chat_id) if chat_id else None
    if isinstance(live, ExternalChatAgent) and live.harness_id == harness_id and live.options:
        if not pending_changes(live.options, chosen):
            return live.options
        # A new pick: the running session knows the agent's models already.
        answered = live.options_for(chosen)
        if answered is not None:
            return answered
    try:
        if workspace_id:
            row = await manager.workspace_store.get_required(workspace_id)
            cwd = Path(row.cwd or row.workspace_root).resolve()
        else:
            cwd = Path.home().resolve()
        return await manager.harnesses.probe_options(harness_id, cwd=cwd, picks=chosen)
    except (KeyError, ValueError) as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except Exception as error:
        # A signed-out or broken agent: the composer shows the reason.
        raise HTTPException(status_code=502, detail=describe_exception(error)) from error


@router.get(
    "/execution-harnesses/{harness_id}/commands",
    response_model=list[HarnessCommand],
    operation_id="list_execution_harness_commands",
)
async def list_execution_harness_commands(
    harness_id: str,
    manager: SessionManagerDep,
    workspace_id: str | None = None,
    chat_id: str | None = None,
) -> list[HarnessCommand]:
    """The agent's own slash commands for the composer: its live session's, or a probe's."""
    live = manager.chat_agents.get(chat_id) if chat_id else None
    if isinstance(live, ExternalChatAgent) and live.harness_id == harness_id and live.commands:
        return live.commands
    try:
        if workspace_id:
            row = await manager.workspace_store.get_required(workspace_id)
            cwd = Path(row.cwd or row.workspace_root).resolve()
        else:
            cwd = Path.home().resolve()
        return await manager.harnesses.probe_commands(harness_id, cwd=cwd)
    except (KeyError, ValueError) as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except Exception as error:
        raise HTTPException(status_code=502, detail=describe_exception(error)) from error
