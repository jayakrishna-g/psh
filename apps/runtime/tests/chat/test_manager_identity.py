from __future__ import annotations

from contextlib import AsyncExitStack

import aiosqlite
import pytest
from local_runtime.chat.sessions import SessionManager as ChatManager
from local_runtime.customization import CustomizationStore
from local_runtime.memory import MarkdownMemoryStore
from local_runtime.persistence.files.file_layout import global_memory_dir, workspace_memory_dir
from local_runtime.persistence.sql.auth_token_store import AuthTokenStore
from local_runtime.persistence.sql.engine import open_db
from local_runtime.schemas.customization import CustomizationSettings
from local_runtime.scratchpad.file_layout import (
    chat_scratchpad_dir,
    chat_scratchpad_manifest_path,
    chat_scratchpad_object_path,
    scratchpad_draft_dir,
    scratchpad_draft_item_path,
    scratchpad_draft_manifest_path,
)
from local_runtime.scratchpad.schema import (
    ChatScratchpadManifest,
    DraftScratchpadManifest,
    ScratchRefInput,
    ScratchType,
)
from local_runtime.settings import RuntimeSettings, data_dir


async def _chunks(*values: bytes):
    for value in values:
        yield value


@pytest.fixture
async def scope_cleanup():
    async with AsyncExitStack() as stack:
        yield stack


@pytest.mark.asyncio
async def test_effective_identity_prefers_canonical_user_id(
    tmp_db: aiosqlite.Connection,
    tmp_session_factory,
    runtime_settings: RuntimeSettings,
) -> None:
    manager = ChatManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await manager.auth.store.save(
        {
            "access_token": "auth-token",
            "user": {
                "id": "user-1",
                "email": "user@example.com",
            },
        }
    )

    effective_user_id, effective_user_email = await manager.auth.effective_identity()

    assert effective_user_id == "user-1"
    assert effective_user_email == "user@example.com"


@pytest.mark.asyncio
async def test_finalize_authenticated_scope_stages_auth_and_user_rows(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
    scope_cleanup: AsyncExitStack,
) -> None:
    monkeypatch.setenv("ZOD_DATA_DIR", str(tmp_path / "data"))

    settings = RuntimeSettings(
        api_gateway_url="http://mock-gateway:8000",
        supabase_url="http://mock-auth:5003",
        default_user_id="ubuntu",
        default_user_email=None,
        default_cwd=tmp_path,
        scope_user_id="ubuntu",
    )

    from local_runtime.persistence.sql.engine import init_db

    # Short-circuit the JWT verifier so refresh_authenticated_user falls
    # straight back to the cached store user without trying to fetch JWKS.
    # (When OIDC isn't configured, ``_build_jwt_verifier`` returns None and
    # the facade reads from the auth store; we want that path here so the
    # data-migration side of finalize is what's exercised.)

    engine, sf = await init_db(settings.db_path, dev_mode=True)
    scope_cleanup.push_async_callback(engine.dispose)
    db = await open_db(settings.db_path)
    scope_cleanup.push_async_callback(db.close)
    manager = ChatManager(settings, db, session_factory=sf)
    scope_cleanup.push_async_callback(manager.close_all)
    await manager.auth.store.save(
        {
            "access_token": "auth-token",
            "user": {
                "id": "user-1",
                "email": "user@example.com",
            },
        }
    )

    # Seed a workspace row so the chat's workspace_id is valid.
    from local_runtime.persistence.sql.models import WorkspaceModel

    async with sf() as session:
        session.add(WorkspaceModel(id="ws-user-1", workspace_root="/tmp/ws", client_context={}))
        await session.commit()

    chat = await manager.store.create_chat(
        user_id="user-1",
        title="Scoped chat",
        metadata={"platform": "desktop"},
        extra={},
        workspace_id="ws-user-1",
    )
    # Init the on-disk segment + its index row so the migration has
    # something to move.
    await manager.message_store.init_chat(workspace_id="ws-user-1", chat_id=chat.chat_id)
    await manager.message_store.append_user_turn(
        workspace_id="ws-user-1", chat_id=chat.chat_id, content="hello"
    )

    draft = await manager.scratchpad.create_draft(
        "ws-user-1",
        draft_id="draft_migrate123",
    )
    scratch_item = await manager.scratchpad.stage_local(
        "ws-user-1",
        draft.draft_id,
        upload_id="upload_migrate_report",
        scratch_type=ScratchType.FILE,
        display_name="report.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"scratchpad-content"),
    )
    scratch_identity = ScratchRefInput(
        scratch_type=ScratchType.FILE,
        ref_id=scratch_item.ref_id,
    )
    await manager.scratchpad.claim(
        draft.draft_id,
        "ws-user-1",
        chat.chat_id,
        [scratch_identity],
        user_message_id="message-scratchpad",
    )
    await manager.scratchpad.finalize_claim(
        draft.draft_id,
        "ws-user-1",
        chat.chat_id,
        [scratch_identity],
        user_message_id="message-scratchpad",
    )

    # A draft from another owner may coexist in the old default scope. It must
    # not be copied just because its workspace is being migrated for user-1.
    foreign_draft_id = "draft_foreign123"
    foreign_draft_dir = scratchpad_draft_dir(
        settings.resolved_data_dir,
        "ws-user-1",
        foreign_draft_id,
    )
    foreign_draft_dir.mkdir(parents=True)
    foreign_manifest = DraftScratchpadManifest(
        workspace_id="ws-user-1",
        draft_id=foreign_draft_id,
        owner_id="user-2",
    )
    (foreign_draft_dir / "manifest.json").write_text(
        foreign_manifest.model_dump_json(),
        encoding="utf-8",
    )
    MarkdownMemoryStore(global_memory_dir(settings.resolved_data_dir)).write_entry(
        name="Response style",
        description="Personal response preference.",
        type="user",
        body="Prefer concise answers.",
    )
    MarkdownMemoryStore(workspace_memory_dir(settings.resolved_data_dir, "ws-user-1")).write_entry(
        name="Build command",
        description="Project build command.",
        type="project",
        body="Run npm build.",
    )
    CustomizationStore(settings.resolved_data_dir).write(
        CustomizationSettings(
            tone="concise",
            custom_instructions="Explain uncommon acronyms.",
        )
    )
    finalized = await manager.auth.finalize_authenticated_scope("user-1")

    assert finalized["current_scope_user_id"] == "ubuntu"
    assert finalized["target_user_id"] == "user-1"
    assert finalized["restart_required"] is True
    assert finalized["migrated"] == {
        "chats": 1,
        "segments": 1,
        "scratchpad_chats": 1,
        "scratchpad_drafts": 1,
        "global_memory_files": 2,
        "workspace_memory_files": 2,
        "customization_files": 1,
    }

    from local_runtime.persistence.sql.engine import init_db as _init_db

    target_engine, target_sf = await _init_db(data_dir("user-1") / "zod.db", dev_mode=True)
    target_db = await open_db(data_dir("user-1") / "zod.db")
    try:
        auth_store = AuthTokenStore(target_sf)
        user = await auth_store.load_user()
        assert user == {"id": "user-1", "email": "user@example.com"}

        async with target_db.execute(
            "SELECT COUNT(1) AS count FROM chat WHERE user_id = ?",
            ("user-1",),
        ) as cursor:
            chat_count = await cursor.fetchone()
        assert int(chat_count["count"]) == 1

        async with target_db.execute(
            "SELECT COUNT(1) AS count FROM chat_segment WHERE chat_id = ?",
            (chat.chat_id,),
        ) as cursor:
            segment_count = await cursor.fetchone()
        assert int(segment_count["count"]) == 1

        # Segment JSONL file was copied onto the target scope's data dir.
        target_segment = (
            data_dir("user-1")
            / "workspaces"
            / "ws-user-1"
            / "chats"
            / chat.chat_id
            / "segment-000.jsonl"
        )
        assert target_segment.exists()
        assert "hello" in target_segment.read_text()

        global_memory = MarkdownMemoryStore(global_memory_dir(data_dir("user-1")))
        workspace_memory = MarkdownMemoryStore(
            workspace_memory_dir(data_dir("user-1"), "ws-user-1")
        )
        assert global_memory.read_entry("response_style") is not None
        assert workspace_memory.read_entry("build_command") is not None
        assert CustomizationStore(data_dir("user-1")).read() == CustomizationSettings(
            tone="concise",
            custom_instructions="Explain uncommon acronyms.",
        )

        target_root = data_dir("user-1")
        target_draft_manifest = DraftScratchpadManifest.model_validate_json(
            scratchpad_draft_manifest_path(
                target_root,
                "ws-user-1",
                draft.draft_id,
            ).read_text(encoding="utf-8")
        )
        assert target_draft_manifest.owner_id == "user-1"
        assert (
            scratchpad_draft_item_path(
                target_root,
                "ws-user-1",
                draft.draft_id,
                scratch_item.ref_id,
            ).read_bytes()
            == b"scratchpad-content"
        )
        assert not scratchpad_draft_dir(
            target_root,
            "ws-user-1",
            foreign_draft_id,
        ).exists()

        target_chat_manifest = ChatScratchpadManifest.model_validate_json(
            chat_scratchpad_manifest_path(
                target_root,
                "ws-user-1",
                chat.chat_id,
            ).read_text(encoding="utf-8")
        )
        migrated_item = target_chat_manifest.references[scratch_item.ref_id]
        assert target_chat_manifest.owner_id == "user-1"
        assert (
            chat_scratchpad_object_path(
                target_root,
                "ws-user-1",
                chat.chat_id,
                scratch_item.target.sha256,
            ).read_bytes()
            == b"scratchpad-content"
        )
        assert migrated_item.agent_path is not None
        assert (
            chat_scratchpad_dir(target_root, "ws-user-1", chat.chat_id) / migrated_item.agent_path
        ).read_bytes() == b"scratchpad-content"

    finally:
        await target_db.close()
        await target_engine.dispose()


@pytest.mark.asyncio
async def test_finalize_authenticated_scope_refuses_scratchpad_symlinks(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ZOD_DATA_DIR", str(tmp_path / "data"))
    settings = RuntimeSettings(
        api_gateway_url="http://mock-gateway:8000",
        supabase_url="http://mock-auth:5003",
        default_user_id="ubuntu",
        default_user_email=None,
        default_cwd=tmp_path,
        scope_user_id="ubuntu",
    )

    from local_runtime.persistence.sql.engine import init_db
    from local_runtime.persistence.sql.models import WorkspaceModel

    engine, sf = await init_db(settings.db_path, dev_mode=True)
    db = await open_db(settings.db_path)
    manager = ChatManager(settings, db, session_factory=sf)
    await manager.auth.store.save(
        {
            "access_token": "auth-token",
            "user": {"id": "user-1", "email": "user@example.com"},
        }
    )
    async with sf() as session:
        session.add(WorkspaceModel(id="ws-user-1", workspace_root="/tmp/ws", client_context={}))
        await session.commit()

    draft = await manager.scratchpad.create_draft(
        "ws-user-1",
        draft_id="draft_symlink123",
    )
    secret = tmp_path / "outside-secret.txt"
    secret.write_text("must-not-migrate", encoding="utf-8")
    link = (
        scratchpad_draft_dir(
            settings.resolved_data_dir,
            "ws-user-1",
            draft.draft_id,
        )
        / "outside-link"
    )
    try:
        link.symlink_to(secret)
    except OSError as exc:  # pragma: no cover - platform permission fallback
        pytest.skip(f"symlinks unavailable: {exc}")

    try:
        with pytest.raises(RuntimeError, match="refuses symlink"):
            await manager.auth.finalize_authenticated_scope("user-1")
        assert not (
            scratchpad_draft_dir(
                data_dir("user-1"),
                "ws-user-1",
                draft.draft_id,
            )
            / "outside-link"
        ).exists()
    finally:
        await manager.close_all()
        await manager.db.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_finalize_authenticated_scope_does_not_copy_memory_between_users(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ZOD_DATA_DIR", str(tmp_path / "data"))
    settings = RuntimeSettings(
        api_gateway_url="http://mock-gateway:8000",
        supabase_url="http://mock-auth:5003",
        default_user_id="ubuntu",
        default_user_email=None,
        default_cwd=tmp_path,
        scope_user_id="user-a",
    )

    from local_runtime.persistence.sql.engine import init_db

    engine, sf = await init_db(settings.db_path, dev_mode=True)
    db = await open_db(settings.db_path)
    manager = ChatManager(settings, db, session_factory=sf)
    await manager.auth.store.save(
        {
            "access_token": "auth-token",
            "user": {"id": "user-b", "email": "user-b@example.com"},
        }
    )
    MarkdownMemoryStore(global_memory_dir(settings.resolved_data_dir)).write_entry(
        name="Private preference",
        description="Belongs to user A's scoped runtime.",
        type="user",
        body="Never copy this to another account.",
    )
    CustomizationStore(settings.resolved_data_dir).write(
        CustomizationSettings(
            tone="friendly",
            custom_instructions="This belongs to user A.",
        )
    )

    try:
        finalized = await manager.auth.finalize_authenticated_scope("user-b")

        assert finalized["restart_required"] is True
        assert finalized["migrated"]["global_memory_files"] == 0
        assert finalized["migrated"]["workspace_memory_files"] == 0
        assert finalized["migrated"]["customization_files"] == 0
        target_memory = MarkdownMemoryStore(global_memory_dir(data_dir("user-b")))
        assert target_memory.read_entry("private_preference") is None
        assert CustomizationStore(data_dir("user-b")).read() == CustomizationSettings()
    finally:
        await manager.close_all()
        await manager.db.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_finalize_authenticated_scope_preserves_existing_target_memory(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ZOD_DATA_DIR", str(tmp_path / "data"))
    settings = RuntimeSettings(
        api_gateway_url="http://mock-gateway:8000",
        supabase_url="http://mock-auth:5003",
        default_user_id="ubuntu",
        default_user_email=None,
        default_cwd=tmp_path,
        scope_user_id="ubuntu",
    )

    from local_runtime.persistence.sql.engine import init_db

    engine, sf = await init_db(settings.db_path, dev_mode=True)
    db = await open_db(settings.db_path)
    manager = ChatManager(settings, db, session_factory=sf)
    await manager.auth.store.save(
        {
            "access_token": "auth-token",
            "user": {"id": "user-b", "email": "user-b@example.com"},
        }
    )
    MarkdownMemoryStore(global_memory_dir(settings.resolved_data_dir)).write_entry(
        name="Response style",
        description="Bootstrap preference.",
        type="user",
        body="Use long answers.",
    )
    target_store = MarkdownMemoryStore(global_memory_dir(data_dir("user-b")))
    target_store.write_entry(
        name="Response style",
        description="Authenticated preference.",
        type="user",
        body="Use concise answers.",
    )

    try:
        finalized = await manager.auth.finalize_authenticated_scope("user-b")

        assert finalized["migrated"]["global_memory_files"] == 0
        entry = target_store.read_entry("response_style")
        assert entry is not None
        assert entry.body == "Use concise answers."
    finally:
        await manager.close_all()
        await manager.db.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_finalize_authenticated_scope_is_noop_for_unscoped_local_runtime(
    runtime_settings: RuntimeSettings,
    tmp_db: aiosqlite.Connection,
    tmp_session_factory,
) -> None:
    manager = ChatManager(runtime_settings, tmp_db, session_factory=tmp_session_factory)
    await manager.auth.store.save(
        {
            "access_token": "auth-token",
            "user": {
                "id": "user-1",
                "email": "user@example.com",
            },
        }
    )

    finalized = await manager.auth.finalize_authenticated_scope("user-1")

    assert finalized["restart_required"] is False
    assert finalized["staged_auth"] is False
    assert finalized["migrated"] == {
        "chats": 0,
        "segments": 0,
        "scratchpad_chats": 0,
        "scratchpad_drafts": 0,
        "global_memory_files": 0,
        "workspace_memory_files": 0,
        "customization_files": 0,
    }
