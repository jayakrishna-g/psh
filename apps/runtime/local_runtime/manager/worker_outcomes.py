"""Recover watched worker outcomes from canonical, durable turn records."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from cairnly_sdk.client.session import StreamSessionState, StreamStatus

from local_runtime.manager.transcripts import checked_transcript_files

if TYPE_CHECKING:
    from local_runtime.manager.service import ManagerService


async def durable_outcomes(
    manager: ManagerService, user_id: str, chat_id: str, watches: list[dict[str, Any]],
) -> list[tuple[StreamSessionState, str, dict[str, Any]]]:
    """A terminal stream alone cannot prove success: Stop also reduces to done.

    Only read history when a watched stream is no longer running. Each source
    submission must still name an actual user line followed by a persisted turn
    boundary. A queue acknowledgement or orphaned snapshot is insufficient.
    """
    _chat, workspace_id = await manager._worker(user_id, chat_id)
    await checked_transcript_files(manager.runtime, workspace_id, chat_id)
    lines = await manager.runtime.message_store.read_ui_history(
        workspace_id=workspace_id, chat_id=chat_id, confined=True,
    )
    await manager._worker(user_id, chat_id)
    wanted = {watch["submission_id"] for watch in watches}
    active: dict[str, str] = {}
    outcomes = []
    for line in lines:
        ui = line.get("ui") or {}
        submission = line.get("submission_id") or ui.get("submission_id")
        if submission in wanted and line.get("id"):
            active[str(submission)] = str(line["id"])
        if line.get("kind") != "turn_meta" or not active:
            continue
        reason = ui.get("finish_reason")
        error = ui.get("error")
        if reason not in {"stop", "end_turn", "length", "user_stopped", "interrupted", "error", "failed"} and not error:
            # A partial/deferred transcript is not a completed assignment.
            continue
        for submission_id, message_id in active.items():
            failed = bool(error) or reason in {"error", "failed"}
            state = StreamSessionState(
                chat_id=chat_id, stream_id="persisted_" + str(line["id"]),
                submission_id=submission_id, user_message_id=message_id,
                status=StreamStatus.error if failed else StreamStatus.done,
                assistant_content=str(ui.get("content") or ""), error=str(error) if error else None,
                prompt_committed=True,
            )
            outcomes.append((state, "error" if failed else "done", {"finish_reason": reason, "error": error}))
        active.clear()
    return outcomes
