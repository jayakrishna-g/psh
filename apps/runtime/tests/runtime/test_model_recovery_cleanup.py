"""Deletion APIs remove saved model input, including archived/completed chats."""
import asyncio
import sqlite3

import pytest
from fastapi.testclient import TestClient
from local_runtime.main import create_runtime_app
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint, RecoveryStore


@pytest.mark.parametrize('scope', ['chat', 'workspace'])
def test_deletion_api_removes_recovery_payload(runtime_settings, scope):
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        workspace = client.post('/api/workspaces', json={
            'workspace_root': str(runtime_settings.default_cwd), 'workspace_key': 'cleanup-test',
        })
        assert workspace.status_code == 200, workspace.text
        workspace_id = workspace.json()['workspace_id']
        response = client.post(f'/api/workspaces/{workspace_id}/chats', json={'title':'cleanup'})
        assert response.status_code == 200, response.text
        chat_id = response.json()['chat_id']
        store = RecoveryStore(runtime_settings.resolved_data_dir)
        record = RecoveryCheckpoint(request_id='cleanup', chat_id=chat_id, workspace_id=workspace_id,
            user_message_id='user', llm_id='model', history_revision='revision', claimed_by='live',
            payload={'messages':['private model input']})
        asyncio.run(store.create(record))
        url = f'/api/workspaces/{workspace_id}' + (f'/chats/{chat_id}' if scope == 'chat' else '')
        response = client.delete(url)
        assert response.status_code in (200, 204), response.text
        assert asyncio.run(store.get(chat_id)) is None
        with sqlite3.connect(store.db_path) as db:
            assert db.execute('SELECT count(*) FROM recovery_payloads').fetchone()[0] == 0
        with pytest.raises(ValueError, match='deleted'):
            asyncio.run(store.create(record))
