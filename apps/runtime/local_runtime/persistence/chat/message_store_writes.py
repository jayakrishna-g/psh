"""Appending and rewriting turns in a chat's active segment."""

from __future__ import annotations

from typing import Any

from pydantic_ai.messages import (
    ImageUrl,
    ModelMessage,
    ModelRequest,
    UserPromptPart,
)

from local_runtime.persistence.chat.message_store_base import MessageStoreBase
from local_runtime.persistence.chat.message_store_lines import (
    _dump_messages,
    _iter_jsonl,
    _message_line_matches,
    _new_id,
    _now_iso,
    _steering_for_message,
    _steering_prefix,
)
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.files.jsonl import read_jsonl_dicts
from local_runtime.runtime.cancellation import run_blocking


class MessageStoreWrites(MessageStoreBase):
    """Turn, activity and metadata writes, and truncation."""

    async def append_runtime_activity(self, *, workspace_id: str, chat_id: str, record: dict) -> None:
        """Persist readable Runtime activity without adding model input."""
        await self._append_lines(workspace_id, chat_id, [{
            "kind": "runtime_activity", "id": record["message_id"],
            "ts": record["created_at"], "record": record,
        }])

    async def append_model_messages(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        messages: list[ModelMessage],
    ) -> list[str]:
        """Append N pydantic-ai ``ModelMessage`` objects as payload-only JSONL
        lines.

        Returns the generated message ids, one per appended line.

        UI metadata (``content_parts``, ``finish_reason``, etc.) does **not**
        live on these lines — it goes on a single ``turn_meta`` line written
        once per turn (see :meth:`append_turn_meta`). Stamping ui_meta on every
        message line caused N-fold duplication in the renderer when a turn
        produced multiple messages (tool call + tool result + final text).
        """
        if not messages:
            return []
        dumps = _dump_messages(messages)
        ids: list[str] = []
        lines: list[dict[str, Any]] = []
        for payload in dumps:
            # A request steered once takes its event id; one merged from
            # several steered requests keeps its own id and lists them all.
            steering = (payload.get("metadata") or {}).get("runtime_steering")
            msg_id = steering["event_id"] if isinstance(steering, dict) else _new_id("msg")
            ids.append(msg_id)
            lines.append(
                {
                    "kind": "model_message",
                    "id": msg_id,
                    "ts": _now_iso(),
                    "payload": payload,
                }
            )
        await self._append_lines(workspace_id, chat_id, lines)
        return ids

    async def append_user_turn(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        content: str,
        ui_meta: dict[str, Any] | None = None,
        images: list[dict[str, Any]] | None = None,
        created_at: str | None = None,
        message_id: str | None = None,
    ) -> str:
        """Append a ``ModelRequest(UserPromptPart)`` line.

        User turns are single-line, so attaching ``ui_meta`` here doesn't
        cause duplication (unlike assistant turns). The metadata carries
        ``created_at`` and edit/regenerate provenance markers.

        When ``images`` is provided (list of dicts with ``url``, ``media_type``,
        ``file_name``, ``file_size``), the pydantic-ai message is stored with
        multimodal content so image context survives history replay.
        """
        if images:
            user_content: list[Any] = []
            if content:
                user_content.append(content)
            user_content.extend(
                ImageUrl(url=img["url"], media_type=img.get("media_type", "image/jpeg"))
                for img in images
            )
        else:
            user_content = content
        msg = ModelRequest(parts=[UserPromptPart(content=user_content)])
        dumps = _dump_messages([msg])
        msg_id = message_id or self.reserve_user_message_id()
        line: dict[str, Any] = {
            "kind": "model_message",
            "id": msg_id,
            "ts": created_at or _now_iso(),
            "payload": dumps[0],
        }
        if ui_meta:
            line["ui"] = ui_meta
        await self._append_lines(workspace_id, chat_id, [line])
        return msg_id

    @staticmethod
    def reserve_user_message_id() -> str:
        """Reserve the opaque ID used by a future durable user-message line.

        The ID itself carries no authority.  Reserving it before Scratchpad
        claim admission lets the claim journal and the eventual structured
        message sidecar share one stable idempotency key.
        """

        return _new_id("msg")

    async def replace_user_turn_from_message(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        target_message_id: str,
        message_id: str,
        content: str,
        ui_meta: dict[str, Any] | None = None,
        created_at: str | None = None,
    ) -> list[dict[str, Any]]:
        """Atomically replace a user turn and everything after it.

        Validation and replacement happen under the same per-Chat lock.  An
        invalid edit/regenerate target therefore cannot truncate history, and
        a failed atomic file replacement leaves the prior segment intact.
        """

        msg = ModelRequest(parts=[UserPromptPart(content=content)])
        payload = _dump_messages([msg])[0]
        replacement: dict[str, Any] = {
            "kind": "model_message",
            "id": message_id,
            "ts": created_at or _now_iso(),
            "payload": payload,
        }
        if ui_meta:
            replacement["ui"] = ui_meta

        async with self._lock_for(chat_id):
            latest_seq = await self._latest_seq_unlocked(chat_id)
            if latest_seq is None:
                raise RuntimeError(f"No segments for chat {chat_id!r} — call init_chat first.")
            file = segment_path(self._data_root, workspace_id, chat_id, latest_seq)
            lines = await run_blocking(_iter_jsonl, file)
            target_idx = next(
                (
                    index
                    for index, line in enumerate(lines)
                    if _message_line_matches(line, target_message_id)
                ),
                None,
            )
            if target_idx is None:
                raise KeyError(
                    f"message_id {target_message_id!r} not found in segment {latest_seq}"
                )
            if self.extract_user_prompt_content(lines[target_idx], message_id=target_message_id) is None:
                raise ValueError("Target is not a user message")
            prefix = _steering_prefix(lines[target_idx], target_message_id)
            dropped = lines[target_idx:]
            kept = [*lines[:target_idx], *([prefix] if prefix else [])]
            if _steering_for_message(lines[target_idx], target_message_id) is not None:
                kept = await self._with_partial_turn_meta(kept, dropped)
            await run_blocking(
                self._publish_and_replace, workspace_id, chat_id, file, dropped, [*kept, replacement]
            )
            return dropped

    async def append_turn_meta(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        mode: str,
        llm_id: str,
        harness_mode: str | None = None,
        usage: dict[str, int] | None = None,
        tool_call_counts: dict[str, int] | None = None,
        capabilities: list[str] | None = None,
        committed_msg_id: str | None = None,
        ui_meta: dict[str, Any] | None = None,
        shell_session: str | None = None,
        shell_session_started: str | None = None,
    ) -> str:
        """Emit the single per-turn bookkeeping + UI line.

        Carries:

        - ``mode``: prompt mode (``append`` / ``edit`` / ``regenerate``)
        - ``llm_id``, ``harness_mode``, ``usage``, ``tool_call_counts``,
          ``capabilities``: analytics / replay
        - ``committed_msg_id``: id of the model_message line that's the
          ``assistant`` message in the UI (typically the last
          ``ModelResponse`` of the turn, with the final text)
        - ``ui_meta``: renderer payload that used to be duplicated across
          every model_message line — ``content``, ``content_parts``,
          ``service_name``, ``model_name``, ``finish_reason``,
          ``request_params``, ``message_metadata``
        - ``shell_session``: the background-shell registry the turn ended on,
          so a later turn can tell the model its shells are gone
        - ``shell_session_started``: the registry the turn's prompt went out
          with, which the notes before that prompt were decided against
        """
        line: dict[str, Any] = {
            "kind": "turn_meta",
            "id": _new_id("turn"),
            "ts": _now_iso(),
            "mode": mode,
            "llm_id": llm_id,
            "capabilities": capabilities or [],
        }
        if harness_mode is not None:
            line["harness_mode"] = harness_mode
        if usage is not None:
            line["usage"] = usage
        if tool_call_counts is not None:
            line["tool_call_counts"] = tool_call_counts
        if committed_msg_id is not None:
            line["committed_msg_id"] = committed_msg_id
        if shell_session is not None:
            line["shell_session"] = shell_session
        if shell_session_started is not None:
            line["shell_session_started"] = shell_session_started
        if ui_meta:
            line["ui"] = ui_meta
        await self._append_lines(workspace_id, chat_id, [line])
        return line["ts"]

    async def append_model_switch(self, *, workspace_id: str, chat_id: str,
                                  request_id: str, from_model: str, to_model: str) -> str:
        """Idempotent UI-only marker; never inject a system prompt into model history."""
        marker_id = f"switch-{request_id}"
        async with self._lock_for(chat_id):
            seq = await self._latest_seq_unlocked(chat_id)
            if seq is None:
                raise RuntimeError("Cannot record a model switch without a chat segment")
            file = segment_path(self._data_root, workspace_id, chat_id, seq)

            def append_once() -> None:
                if not any(line.get("id") == marker_id for line in read_jsonl_dicts(file)):
                    self._publish_and_write(file, [{"kind": "model_switch", "id": marker_id, "ts": _now_iso(),
                                                    "from_model": from_model, "to_model": to_model}])

            await run_blocking(append_once)
        return marker_id

    async def append_plan_saved(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        slug: str,
        name: str,
        content: str,
        harness_id: str = "cairnly",
    ) -> str:
        """Persist a plan-saved marker so the renderer can recover the Plan
        card on chat reload (without depending on socket replay)."""
        msg_id = _new_id("plan")
        line = {
            "kind": "plan_saved",
            "id": msg_id,
            "ts": _now_iso(),
            "slug": slug,
            "name": name,
            "content": content,
            "harness_id": harness_id,
        }
        await self._append_lines(workspace_id, chat_id, [line])
        return msg_id

    async def truncate_from_message(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        message_id: str,
        inclusive: bool = True,
    ) -> list[dict[str, Any]]:
        """Truncate the latest segment at ``message_id``.

        ``inclusive=True`` (default) drops the target line itself — used
        by the *edit* prompt mode, where the user replaces a prior user
        turn with fresh content.

        ``inclusive=False`` keeps the target line — used by *regenerate*
        where we keep the user turn and only discard the model response
        that followed it.

        Returns the raw JSONL lines that were removed (in original order)
        so callers can recover the content of the dropped messages.

        Only the latest segment is considered. Raises ``KeyError`` if
        the message id isn't found there (e.g. it lives in a
        pre-compaction segment).
        """
        async with self._lock_for(chat_id):
            latest_seq = await self._latest_seq_unlocked(chat_id)
            if latest_seq is None:
                raise RuntimeError(f"No segments for chat {chat_id!r} — call init_chat first.")
            file = segment_path(self._data_root, workspace_id, chat_id, latest_seq)
            lines = await run_blocking(_iter_jsonl, file)
            target_idx = next(
                (
                    i
                    for i, line in enumerate(lines)
                    if line.get("kind") == "model_message" and line.get("id") == message_id
                ),
                None,
            )
            if target_idx is None:
                raise KeyError(f"message_id {message_id!r} not found in segment {latest_seq}")
            split_at = target_idx if inclusive else target_idx + 1
            keep = lines[:split_at]
            dropped = lines[split_at:]
            await run_blocking(self._publish_and_replace, workspace_id, chat_id, file, dropped, keep)
            return dropped
