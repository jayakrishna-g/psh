"""Persist a planned model switch without overwriting a later user selection."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

from local_runtime.composer import normalize_composer_preferences
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint

if TYPE_CHECKING:
    from cairnly_sdk.chat import ChatService
    from cairnly_sdk.core.composer import ComposerPreferences as SdkComposerPreferences

    from local_runtime.llm.registry import LlmRegistry
    from local_runtime.persistence.chat.request_recovery import RecoveryStore


async def persist_fallback_selection(chat_service: ChatService, record: RecoveryCheckpoint, *, registry: LlmRegistry | None = None, store: RecoveryStore | None = None) -> bool:
    chat = await chat_service.get_chat(record.chat_id, record.payload["user_id"])
    if chat is None or chat.status != "active":
        return False
    current = normalize_composer_preferences((chat.metadata or {}).get("composer_preferences"))
    target = normalize_composer_preferences(record.payload["composer_preferences"])
    planned_target = target
    source = normalize_composer_preferences(record.payload["fallback_source_preferences"])
    if current != target and current != source:
        return False
    if registry is not None and store is not None and not record.payload.get("fallback_reasoning_resolved"):
        models = await registry.list_models(incognito=target.incognito)
        model = next((entry for entry in models if entry.get("id") == record.llm_id), None)
        if model is None:
            return False
        levels = model.get("reasoning_levels") or []
        effort = target.thinking_level
        if not model.get("supports_reasoning") or effort not in levels:
            default = model.get("default_reasoning_effort")
            effort = default if model.get("supports_reasoning") and default in levels else None
        target = target.model_copy(update={"thinking_level": effort})
        payload = {**record.payload, "composer_preferences": target.model_dump(mode="json"),
                   "fallback_reasoning_resolved": True}
        updated = await store.update(record.chat_id, record.request_id, payload=payload)
        if updated is None or not updated.recoverable or updated.state != "switching_model":
            return False
        record.payload = updated.payload
    # Catalog resolution may await network I/O; do not overwrite a selection
    # made while that lookup was in progress.
    chat = await chat_service.get_chat(record.chat_id, record.payload["user_id"])
    if chat is None or chat.status != "active":
        return False
    current = normalize_composer_preferences((chat.metadata or {}).get("composer_preferences"))
    if current not in (source, planned_target, target):
        return False
    if current == target:
        return True
    await chat_service.update_chat(
        record.chat_id,
        record.payload["user_id"],
        # The SDK stores the model with model_dump(); the runtime's preferences
        # carry fields the SDK's model does not.
        composer_preferences=cast("SdkComposerPreferences", target),
    )
    return True
