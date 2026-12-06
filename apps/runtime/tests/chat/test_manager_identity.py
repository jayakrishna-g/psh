from __future__ import annotations

from contextlib import AsyncExitStack

import aiosqlite
import pytest
from local_runtime.chat.sessions import SessionManager as ChatManager
from local_runtime.settings import RuntimeSettings


async def _chunks(*values: bytes):
    for value in values:
        yield value


@pytest.fixture
async def scope_cleanup():
    async with AsyncExitStack() as stack:
        yield stack


@pytest.mark.asyncio
async def test_effective_identity_stays_local_when_signed_in_to_cairnly_cloud(
    tmp_db: aiosqlite.Connection,
    tmp_session_factory,
    runtime_settings: RuntimeSettings,
) -> None:
    manager = ChatManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    signed_out = await manager.auth.effective_identity()
    await manager.auth.store.save(
        {
            "access_token": "auth-token",
            "user": {
                "id": "cloud-user-1",
                "email": "user@example.com",
            },
        }
    )

    signed_in = await manager.auth.effective_identity()

    assert signed_in == signed_out
    assert signed_in[0] == runtime_settings.default_user_id
