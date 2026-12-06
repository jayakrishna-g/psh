from types import SimpleNamespace

import pytest
from local_runtime.chat.model_fallback import persist_fallback_selection
from local_runtime.composer import normalize_composer_preferences
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint


@pytest.mark.asyncio
@pytest.mark.parametrize("current,expected", [("cairnly-coding", True), ("cairnly-work", True), ("cairnly-data", False)])
async def test_fallback_selection_is_sticky_idempotent_and_respects_manual_change(current, expected):
    source = normalize_composer_preferences({"llm_id": "cairnly-coding"}).model_dump(mode="json")
    target = {**source, "llm_id": "cairnly-work"}
    chat = SimpleNamespace(status="active", metadata={"composer_preferences": {**source, "llm_id": current}})

    from cairnly_sdk.chat import ChatService

    async def get(chat_id, user_id, *, allow_create):
        if user_id != "user":
            raise KeyError(user_id)
        return chat

    async def update(chat_id, user_id, **kwargs):
        if user_id != "user":
            raise KeyError(user_id)
        chat.metadata.update(kwargs["metadata_updates"])
        return chat

    service = ChatService(SimpleNamespace(get_chat=get, update_chat=update))
    record = RecoveryCheckpoint(
        request_id="r", chat_id="c", workspace_id="w", user_message_id="u",
        llm_id="cairnly-work", history_revision="h", state="switching_model",
        payload={"user_id": "user", "fallback_source_preferences": source, "composer_preferences": target},
    )
    assert await persist_fallback_selection(service, record) is expected
    assert chat.metadata["composer_preferences"]["llm_id"] == ("cairnly-work" if expected else current)

@pytest.mark.asyncio
async def test_fallback_normalizes_and_persists_target_reasoning(tmp_path):
    from unittest.mock import AsyncMock

    from local_runtime.persistence.chat.request_recovery import RecoveryStore
    source = normalize_composer_preferences({'llm_id':'cairnly-coding','thinking_level':'max'}).model_dump(mode='json')
    record = RecoveryCheckpoint(request_id='r', chat_id='c', workspace_id='w', user_message_id='u', llm_id='cairnly-work', history_revision='h', state='switching_model', payload={'user_id':'user','fallback_source_preferences':source,'composer_preferences':{**source,'llm_id':'cairnly-work'}})
    store = RecoveryStore(tmp_path)
    await store.create(record)
    chat = SimpleNamespace(status='active', metadata={'composer_preferences':source})
    service = SimpleNamespace(get_chat=AsyncMock(return_value=chat), update_chat=AsyncMock())
    registry = SimpleNamespace(list_models=AsyncMock(return_value=[{'id':'cairnly-work','supports_reasoning':True,'reasoning_levels':['low','medium','xhigh'],'default_reasoning_effort':'xhigh'}]))
    assert await persist_fallback_selection(service, record, registry=registry, store=store)
    assert service.update_chat.call_args.kwargs['composer_preferences'].thinking_level == 'xhigh'
    assert (await store.get('c')).payload['composer_preferences']['thinking_level'] == 'xhigh'

@pytest.mark.asyncio
async def test_manual_selection_during_fallback_catalog_lookup_wins(tmp_path):
    from unittest.mock import AsyncMock

    from local_runtime.persistence.chat.request_recovery import RecoveryStore
    source = normalize_composer_preferences({'llm_id':'cairnly-coding'}).model_dump(mode='json')
    record = RecoveryCheckpoint(request_id='r', chat_id='c', workspace_id='w', user_message_id='u', llm_id='cairnly-work', history_revision='h', state='switching_model', payload={'user_id':'user','fallback_source_preferences':source,'composer_preferences':{**source,'llm_id':'cairnly-work'}})
    store = RecoveryStore(tmp_path)
    await store.create(record)
    chat = SimpleNamespace(status='active', metadata={'composer_preferences':source})
    async def catalog(**_):
        chat.metadata['composer_preferences'] = {**source,'llm_id':'cairnly-data'}
        return [{'id':'cairnly-work','supports_reasoning':False}]
    service = SimpleNamespace(get_chat=AsyncMock(return_value=chat), update_chat=AsyncMock())
    assert not await persist_fallback_selection(service, record, registry=SimpleNamespace(list_models=catalog), store=store)
    service.update_chat.assert_not_awaited()
