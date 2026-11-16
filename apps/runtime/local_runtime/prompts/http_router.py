"""Discover reusable workspace prompts for the slash picker."""

import asyncio
from pathlib import Path

from fastapi import APIRouter, HTTPException
from local_runtime.deps import WorkspaceRegistryDep, WorkspaceStoreDep
from local_runtime.prompts.files import load_prompts
from pydantic import BaseModel

router = APIRouter(prefix="/api/prompts", tags=["prompts"])


class PromptInfo(BaseModel):
    name: str
    description: str
    argument_hint: str
    source_path: str


@router.get("", response_model=list[PromptInfo], operation_id="list_prompts")
async def list_prompts(
    registry: WorkspaceRegistryDep,
    store: WorkspaceStoreDep,
    workspace_id: str,
) -> list[PromptInfo]:
    workspace = await registry.get(workspace_id)
    if workspace is not None:
        root = workspace.workspace_root
    else:
        try:
            row = await store.get(workspace_id)
        except KeyError as exc:
            raise HTTPException(404, "Workspace not found") from exc
        root = Path(row.workspace_root).expanduser().resolve()
    prompts = await asyncio.to_thread(load_prompts, root)
    return [
        PromptInfo(
            name=p.name,
            description=p.description,
            argument_hint=p.argument_hint,
            source_path=p.source_path,
        )
        for p in prompts
    ]
