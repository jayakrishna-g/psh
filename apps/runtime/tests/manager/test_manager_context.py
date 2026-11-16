from __future__ import annotations

import asyncio
from contextvars import copy_context
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from local_runtime.chat.sessions import SessionManager
from local_runtime.manager.context import observation_only


@pytest.mark.parametrize("chat_id,read_only", [
    ("manager_check", True), ("manager_user", False), ("worker", False),
])
async def test_abandoned_turn_scope_can_close_in_a_finalizer_context(chat_id, read_only):
    manager = SessionManager.__new__(SessionManager)
    manager.store = SimpleNamespace(get_chat_ownership=AsyncMock(return_value=("user", "workspace")))
    closed = []

    async def turn():
        try:
            async with manager._resume_manager_scope(chat_id, read_only=read_only):
                yield observation_only.get()
        finally:
            closed.append(True)

    caller_token = observation_only.set(True)
    try:
        events = turn()
        assert await asyncio.create_task(anext(events), context=copy_context()) is read_only
        # Abandoned async generators are closed by a separate task/context.
        await events.aclose()
        assert closed == [True]
        assert observation_only.get() is True
    finally:
        observation_only.reset(caller_token)


async def test_completed_turn_scope_restores_its_callers_authority():
    manager = SessionManager.__new__(SessionManager)
    manager.store = SimpleNamespace(get_chat_ownership=AsyncMock(return_value=("user", "workspace")))
    caller_token = observation_only.set(True)
    try:
        async with manager._resume_manager_scope("manager_user", read_only=False):
            assert observation_only.get() is False
        assert observation_only.get() is True
    finally:
        observation_only.reset(caller_token)
