import pytest
from local_runtime.chat.sessions import SessionManager


@pytest.fixture
async def runtime(tmp_db, tmp_session_factory, runtime_settings):
    manager = SessionManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await manager.manager_thread.configure('test-user', enabled=True)
    yield manager
    await manager.close_all()


async def test_worker_status_is_bounded_owned_and_excludes_archived_chats(runtime, tmp_path, monkeypatch):
    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    async def create(owner='test-user'):
        return await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id=owner)
    owned, other, archived = await create(), await create('someone-else'), await create()
    await runtime.chat_repository.archive_chat(archived.chat_id, user_id='test-user')
    monkeypatch.setattr(runtime, 'task_monitors_for_chat', lambda chat_id: [
        {'task_id': 'bg_test', 'description': 'Run pytest', 'listening': True, 'pending_event': None, 'output': 'private output'},
        {'task_id': 'finished', 'description': 'Old test run', 'listening': False, 'pending_event': None},
    ])
    result = await runtime.manager_thread.worker_status('test-user', [owned.chat_id, other.chat_id, archived.chat_id, 'missing', owned.chat_id])
    assert [row['chat_id'] for row in result['chats']] == [owned.chat_id]
    assert result['chats'][0]['task_monitors'] == [{'description': 'Run pytest', 'listening': True, 'pending_event': None}]
    with pytest.raises(ValueError):
        await runtime.manager_thread.worker_status('test-user', [str(i) for i in range(51)])
    with pytest.raises(PermissionError):
        await runtime.manager_thread.worker_status('someone-else', [other.chat_id])
    await runtime.manager_thread.configure('test-user', enabled=False)
    with pytest.raises(PermissionError):
        await runtime.manager_thread.worker_status('test-user', [owned.chat_id])


async def test_worker_status_http_validation_and_archived_workspace(runtime, tmp_path):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from local_runtime.manager.http_router import router

    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    chat = await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id='test-user')
    own = await runtime.manager_thread.ensure_session('test-user', llm_id='test-model')
    app = FastAPI()
    app.state.manager = runtime
    app.include_router(router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url='http://runtime') as client:
        path = '/api/manager/worker-status'
        for params in [[], [('chat_id', '../escape')], [('chat_id', str(i)) for i in range(51)]]:
            assert (await client.get(path, params=params)).status_code == 422
        result = await client.get(path, params=[('chat_id', chat.chat_id), ('chat_id', own['chat_id'])])
        assert result.status_code == 200
        assert [row['chat_id'] for row in result.json()['chats']] == [chat.chat_id]
        await runtime.manager_thread.archive_workspace('test-user', workspace.id)
        result = await client.get(path, params={'chat_id': chat.chat_id})
        assert result.json() == {'chats': []}
        await runtime.manager_thread.configure('test-user', enabled=False)
        assert (await client.get(path, params={'chat_id': chat.chat_id})).status_code == 403


async def test_worker_status_preserves_reference_order_and_deduplicates(runtime, tmp_path):
    workspace = await runtime.workspace_store.upsert(str(tmp_path))
    first = await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id='test-user')
    second = await runtime.chat_repository.create_chat(workspace_id=workspace.id, user_id='test-user')
    result = await runtime.manager_thread.worker_status('test-user', [first.chat_id, second.chat_id, first.chat_id])
    assert [row['chat_id'] for row in result['chats']] == [first.chat_id, second.chat_id]
