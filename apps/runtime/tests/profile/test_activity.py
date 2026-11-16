from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from types import SimpleNamespace

import pytest
from local_runtime.persistence.chat.chat_metadata import ChatMetadata, ChatUsage
from local_runtime.profile.activity import build_profile_activity


@dataclass
class _WorkspaceStore:
    rows: list[object]

    async def list(self) -> list[object]:
        return self.rows


@dataclass
class _ChatRepository:
    chats_by_workspace: dict[str, list[object]]

    async def list_chats(self, *, workspace_id: str, limit: int = 20) -> list[object]:
        assert limit >= 10_000
        return self.chats_by_workspace.get(workspace_id, [])


@dataclass
class _MessageStore:
    lines_by_chat: dict[tuple[str, str], list[dict]]

    async def read_ui_history(self, *, workspace_id: str, chat_id: str) -> list[dict]:
        return self.lines_by_chat.get((workspace_id, chat_id), [])


@dataclass
class _ChatMetaStore:
    metas_by_chat: dict[tuple[str, str], ChatMetadata]

    def load(self, *, workspace_id: str, chat_id: str) -> ChatMetadata:
        return self.metas_by_chat.get(
            (workspace_id, chat_id),
            ChatMetadata(chat_id=chat_id, workspace_id=workspace_id),
        )


@pytest.mark.asyncio
async def test_profile_activity_aggregates_local_runtime_usage_by_day() -> None:
    workspace = SimpleNamespace(id="ws_1")
    chats = [
        SimpleNamespace(
            chat_id="chat_1",
            metadata={"composer_preferences": {"llm_id": "model-a"}},
        ),
        SimpleNamespace(
            chat_id="chat_2",
            metadata={"composer_preferences": {"llm_id": "model-a"}},
        ),
        SimpleNamespace(
            chat_id="chat_3",
            metadata={"composer_preferences": {"llm_id": "model-b"}},
        ),
    ]
    manager = SimpleNamespace(
        workspace_store=_WorkspaceStore([workspace]),
        chat_repository=_ChatRepository({"ws_1": chats}),
        chat_meta_store=_ChatMetaStore(
            {
                ("ws_1", "chat_1"): ChatMetadata(
                    chat_id="chat_1",
                    workspace_id="ws_1",
                    turn_count=2,
                    cumulative_usage=ChatUsage(total_tokens=120),
                ),
                ("ws_1", "chat_2"): ChatMetadata(
                    chat_id="chat_2",
                    workspace_id="ws_1",
                    turn_count=1,
                    cumulative_usage=ChatUsage(total_tokens=30),
                ),
                ("ws_1", "chat_3"): ChatMetadata(
                    chat_id="chat_3",
                    workspace_id="ws_1",
                    turn_count=1,
                    cumulative_usage=ChatUsage(total_tokens=40),
                ),
            }
        ),
        message_store=_MessageStore(
            {
                ("ws_1", "chat_1"): [
                    {
                        "kind": "turn_meta",
                        "ts": "2026-06-14T10:00:00+00:00",
                        "usage": {"total_tokens": 50},
                    },
                    {
                        "kind": "turn_meta",
                        "ts": "2026-06-16T10:00:00+00:00",
                        "usage": {"total_tokens": 70},
                    },
                ],
                ("ws_1", "chat_2"): [
                    {
                        "kind": "turn_meta",
                        "ts": "2026-06-16T11:00:00+00:00",
                        "usage": {"input_tokens": 10, "output_tokens": 20},
                    },
                ],
                ("ws_1", "chat_3"): [
                    {
                        "kind": "turn_meta",
                        "ts": "2026-06-01T10:00:00+00:00",
                        "usage": {"total_tokens": 40},
                    },
                ],
            }
        ),
    )

    activity = await build_profile_activity(
        manager,
        days=3,
        today=date(2026, 6, 16),
    )

    assert activity.period_days == 3
    assert activity.totals.workspaces == 1
    assert activity.totals.chats == 3
    assert activity.totals.turns == 4
    assert activity.totals.total_tokens == 190
    assert activity.totals.active_days == 2
    assert activity.top_model is not None
    assert activity.top_model.model == "model-a"
    assert activity.top_model.chat_count == 2
    assert activity.top_model.total_tokens == 150
    assert [day.date for day in activity.daily_usage] == [
        "2026-06-14",
        "2026-06-15",
        "2026-06-16",
    ]
    assert [day.total_tokens for day in activity.daily_usage] == [50, 0, 100]
    assert [day.chat_count for day in activity.daily_usage] == [1, 0, 2]
