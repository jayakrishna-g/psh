"""Authenticated HTTP boundary for opt-in chat history recovery."""

from __future__ import annotations

from fastapi import APIRouter

from local_runtime.deps import SessionManagerDep
from local_runtime.persistence.chat.recovery import (
    ChatRecoveryRequest,
    ChatRecoveryResult,
    ChatRecoveryStatus,
)

router = APIRouter(prefix="/api/chat-recovery", tags=["chat-recovery"])


@router.post("/status", response_model=ChatRecoveryStatus)
async def get_chat_recovery_status(
    body: ChatRecoveryRequest,
    manager: SessionManagerDep,
) -> ChatRecoveryStatus:
    return await manager.chat_history_recovery.status(workspaces=body.workspaces)


@router.post("/run", response_model=ChatRecoveryResult)
async def run_chat_recovery(
    body: ChatRecoveryRequest,
    manager: SessionManagerDep,
) -> ChatRecoveryResult:
    user_id, _ = await manager.auth.effective_identity()
    return await manager.chat_history_recovery.recover(
        user_id=user_id,
        workspaces=body.workspaces,
    )


__all__ = ["router"]
