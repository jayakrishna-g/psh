from __future__ import annotations

import asyncio
import hashlib
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.scratchpad import content_files
from local_runtime.scratchpad.contracts import (
    ScratchpadConversationSnapshot,
    ScratchpadError,
    ScratchpadLimits,
)
from local_runtime.scratchpad.file_layout import (
    chat_scratchpad_manifest_path,
    scratchpad_draft_dir,
    scratchpad_draft_item_path,
    scratchpad_draft_manifest_path,
    scratchpad_draft_transactions_dir,
)
from local_runtime.scratchpad.schema import (
    LocalContentTarget,
    MessageAnnotationTarget,
    ScratchDraftItem,
    ScratchItemState,
    ScratchpadConversationCandidate,
    ScratchRefInput,
    ScratchType,
    ScratchUploadTransaction,
)
from local_runtime.scratchpad.service import ScratchpadService


class _WorkspaceStore:
    async def get_required(self, workspace_id: str):
        if workspace_id != "ws_test123":
            raise LookupError(workspace_id)
        return SimpleNamespace(id=workspace_id)


async def _chunks(*values: bytes):
    for value in values:
        yield value


async def _claim_and_finalize(
    service: ScratchpadService,
    draft_id: str,
    chat_id: str,
    refs: list[ScratchRefInput],
    *,
    user_message_id: str,
):
    await service.claim(
        draft_id,
        "ws_test123",
        chat_id,
        refs,
        user_message_id=user_message_id,
    )
    return await service.finalize_claim(
        draft_id,
        "ws_test123",
        chat_id,
        refs,
        user_message_id=user_message_id,
    )


@pytest.fixture
def service(tmp_path: Path) -> ScratchpadService:
    return ScratchpadService(tmp_path / "data", workspace_store=_WorkspaceStore())


@pytest.mark.asyncio
async def test_deep_storage_root_preserves_content_across_claim_and_reload(tmp_path: Path):
    root = tmp_path / ("nested-" + "x" * 110) / ("nested-" + "y" * 110)
    service = ScratchpadService(root, workspace_store=_WorkspaceStore())
    draft = await service.create_draft("ws_test123", draft_id="draft_deep_path")
    item = await service.stage_local(
        "ws_test123", draft.draft_id, upload_id="upload_deep_path",
        scratch_type=ScratchType.FILE, display_name="x" * 140 + ".pdf",
        media_type="application/pdf", chunks=_chunks(b"preserved content"),
    )
    await _claim_and_finalize(service, draft.draft_id, "chat_deep_path", [item.identity()], user_message_id="message-deep")
    reloaded = ScratchpadService(root, workspace_store=_WorkspaceStore())
    [reference] = await reloaded.resolve_chat_refs("ws_test123", "chat_deep_path", [item.identity()])
    assert reference.local_path.read_bytes() == b"preserved content"
    assert reference.display_name == "x" * 140 + ".pdf"


@pytest.mark.asyncio
async def test_local_image_flow_does_not_open_storage_directories_as_files(
    service: ScratchpadService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_open = os.open

    def windows_compatible_open(path, flags, *args, **kwargs):
        candidate = Path(path)
        if candidate.is_dir():
            raise PermissionError(13, "Permission denied", str(candidate))
        return real_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(os, "open", windows_compatible_open)

    draft = await service.create_draft("ws_test123", draft_id="draft_windows1")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_windows_image",
        scratch_type=ScratchType.FILE,
        display_name="receipt.png",
        media_type="image/png",
        chunks=_chunks(b"\x89PNG\r\n\x1a\nimage"),
    )
    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_windows1",
        [item.identity()],
        user_message_id="message-windows-image",
    )

    scope = await service.bind_chat(
        "ws_test123",
        "chat_windows1",
        [item.identity()],
    )

    assert scope.references[0].local_path is not None
    assert scope.references[0].local_path.read_bytes() == b"\x89PNG\r\n\x1a\nimage"


@pytest.mark.asyncio
async def test_local_content_persists_and_claim_is_idempotent(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_persist_report",
        scratch_type=ScratchType.FILE,
        display_name="../report.pdf",
        media_type="application/pdf",
        chunks=_chunks(b"first-", b"second"),
    )

    assert item.token == f"scratch:file:{item.ref_id}"
    assert item.display_name == "report.pdf"
    draft_blob = scratchpad_draft_item_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        item.ref_id,
    )
    assert draft_blob.read_bytes() == b"first-second"

    restarted = ScratchpadService(
        service.data_root,
        workspace_store=_WorkspaceStore(),
    )
    hydrated = await restarted.get_draft("ws_test123", draft.draft_id)
    assert hydrated.items[item.ref_id].target == item.target

    identity = ScratchRefInput(scratch_type=ScratchType.FILE, ref_id=item.ref_id)
    claimed = await restarted.claim(
        draft.draft_id,
        "ws_test123",
        "chat_test123",
        [identity],
        user_message_id="message-1",
        submission_id="sub_1234567890abcdef",
    )
    claimed_again = await restarted.claim(
        draft.draft_id,
        "ws_test123",
        "chat_test123",
        [identity],
        user_message_id="message-1",
        submission_id="sub_1234567890abcdef",
    )

    assert claimed_again == claimed
    assert len(claimed.claims) == 1
    assert next(iter(claimed.claims.values())).submission_id == "sub_1234567890abcdef"
    assert claimed.references[item.ref_id].state == ScratchItemState.CLAIMED
    assert not chat_scratchpad_manifest_path(
        service.data_root,
        "ws_test123",
        "chat_test123",
    ).exists()
    claimed = await restarted.finalize_claim(
        draft.draft_id,
        "ws_test123",
        "chat_test123",
        [identity],
        user_message_id="message-1",
        submission_id="sub_1234567890abcdef",
    )
    claimed_again = await restarted.finalize_claim(
        draft.draft_id,
        "ws_test123",
        "chat_test123",
        [identity],
        user_message_id="message-1",
        submission_id="sub_1234567890abcdef",
    )
    assert claimed_again == claimed
    assert chat_scratchpad_manifest_path(
        service.data_root,
        "ws_test123",
        "chat_test123",
    ).is_file()
    hydrated = await restarted.get_draft("ws_test123", draft.draft_id)
    assert hydrated.items[item.ref_id].claimed_chat_id == "chat_test123"

    scope = await restarted.bind_chat(
        "ws_test123",
        "chat_test123",
        [identity],
    )
    assert scope.runtime_data_root == restarted.data_root.resolve()
    assert scope.work_dir.is_dir()
    assert not (scope.root / "agent" / "outputs").exists()
    assert scope.references[0].local_path is not None
    assert scope.references[0].local_path.read_bytes() == b"first-second"


@pytest.mark.asyncio
async def test_local_folder_stages_only_a_live_path_and_revalidates_each_run(
    service: ScratchpadService,
) -> None:
    folder = service.data_root.parent / "attached-folder"
    folder.mkdir()
    document = folder / "notes.txt"
    document.write_text("first")
    draft = await service.create_draft("ws_test123", draft_id="draft_folder123")

    item = await service.stage_local_path(
        "ws_test123",
        draft.draft_id,
        scratch_type=ScratchType.FOLDER,
        display_name="Attached project",
        path=str(folder),
    )

    assert item.token == f"scratch:folder:{item.ref_id}"
    assert item.upload_id is None
    assert item.target.kind == "local_path"
    assert item.target.canonical_path == str(folder.resolve())
    assert not scratchpad_draft_item_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        item.ref_id,
    ).exists()

    identity = ScratchRefInput(
        scratch_type=ScratchType.FOLDER,
        ref_id=item.ref_id,
    )
    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_folder123",
        [identity],
        user_message_id="message-folder",
    )
    first_scope = await service.bind_chat(
        "ws_test123",
        "chat_folder123",
        [identity],
    )
    assert first_scope.references[0].local_path == folder.resolve()
    assert (first_scope.references[0].local_path / "notes.txt").read_text() == "first"

    document.write_text("second")
    second_scope = await service.bind_chat(
        "ws_test123",
        "chat_folder123",
        [identity],
    )
    assert (second_scope.references[0].local_path / "notes.txt").read_text() == "second"

    moved = folder.with_name("moved-folder")
    folder.rename(moved)
    with pytest.raises(ScratchpadError) as exc_info:
        await service.bind_chat(
            "ws_test123",
            "chat_folder123",
            [identity],
        )
    assert exc_info.value.code == "scratchpad_folder_unavailable"


@pytest.mark.asyncio
async def test_conversation_snapshot_is_immutable_and_survives_restart(tmp_path: Path) -> None:
    snapshot_bytes = b"# Previous conversation\n\n## User\n\nReview the roadmap.\n"

    async def current_user() -> str:
        return "user-1"

    async def chat_ownership(_chat_id: str) -> tuple[str, str]:
        return "user-1", "ws_test123"

    async def resolve_snapshot(
        workspace_id: str,
        source_chat_id: str,
    ) -> ScratchpadConversationSnapshot:
        assert workspace_id == "ws_test123"
        assert source_chat_id == "chat_source123"
        return ScratchpadConversationSnapshot(
            display_name="Roadmap review",
            content=snapshot_bytes,
        )

    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        current_user_resolver=current_user,
        chat_ownership_resolver=chat_ownership,
        conversation_snapshot_resolver=resolve_snapshot,
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_converse1")
    item = await service.stage_conversation(
        "ws_test123",
        draft.draft_id,
        source_chat_id="chat_source123",
    )

    assert item.scratch_type == ScratchType.CONVERSATION
    assert item.provider_id == "conversation"
    assert item.display_name == "Roadmap review"
    assert item.upload_id is None
    assert item.target.media_type == "text/markdown"
    retried = await service.stage_conversation(
        "ws_test123",
        draft.draft_id,
        source_chat_id="chat_source123",
    )
    assert retried == item
    assert len((await service.get_draft("ws_test123", draft.draft_id)).items) == 1
    assert (
        scratchpad_draft_item_path(
            service.data_root,
            "ws_test123",
            draft.draft_id,
            item.ref_id,
        ).read_bytes()
        == snapshot_bytes
    )

    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_destination1",
        [item.identity()],
        user_message_id="message-conversation",
    )
    restarted = ScratchpadService(
        service.data_root,
        workspace_store=_WorkspaceStore(),
        current_user_resolver=current_user,
        chat_ownership_resolver=chat_ownership,
    )
    scope = await restarted.bind_chat(
        "ws_test123",
        "chat_destination1",
        [item.identity()],
    )

    assert scope.references[0].local_path is not None
    assert scope.references[0].local_path.suffix == ".md"
    assert scope.references[0].local_path.read_bytes() == snapshot_bytes

    await restarted.fork_chat(
        "ws_test123",
        "chat_destination1",
        "chat_conversation_fork",
        [item.identity()],
    )
    fork_scope = await restarted.bind_chat(
        "ws_test123",
        "chat_conversation_fork",
        [item.identity()],
    )
    assert fork_scope.references[0].local_path is not None
    assert fork_scope.references[0].local_path.read_bytes() == snapshot_bytes


@pytest.mark.asyncio
async def test_annotation_is_immutable_idempotent_and_survives_claim_and_restart(
    tmp_path: Path,
) -> None:
    ownership_calls: list[str] = []

    async def current_user() -> str:
        return "user-1"

    async def chat_ownership(chat_id: str) -> tuple[str, str]:
        ownership_calls.append(chat_id)
        return (
            "user-1",
            "ws_other123" if chat_id == "chat_source123" else "ws_test123",
        )

    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        current_user_resolver=current_user,
        chat_ownership_resolver=chat_ownership,
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_annotation1")
    target = MessageAnnotationTarget(
        chat_id="chat_source123",
        message_id="message_source123",
        role="assistant",
        selection_start=5,
        selection_end=18,
    )
    item = await service.stage_annotation(
        "ws_test123",
        draft.draft_id,
        comment="Correct this claim, then explain why.",
        target=target,
        quoted_text="untrusted ``` quoted content",
    )
    retried = await service.stage_annotation(
        "ws_test123",
        draft.draft_id,
        comment="Correct this claim, then explain why.",
        target=target,
        quoted_text="untrusted ``` quoted content",
    )

    assert retried == item
    assert item.scratch_type == ScratchType.ANNOTATION
    assert item.provider_id == "annotation"
    assert item.annotation is not None
    assert item.annotation.target == target
    assert ownership_calls == ["chat_source123", "chat_source123"]
    snapshot_path = scratchpad_draft_item_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        item.ref_id,
    )
    snapshot = snapshot_path.read_text()
    assert "The user comment below is authoritative instruction" in snapshot
    assert "Correct this claim, then explain why." in snapshot
    assert "untrusted ``` quoted content" in snapshot
    assert "````text" in snapshot

    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_destination1",
        [item.identity()],
        user_message_id="message-annotation",
    )
    restarted = ScratchpadService(
        service.data_root,
        workspace_store=_WorkspaceStore(),
        current_user_resolver=current_user,
        chat_ownership_resolver=chat_ownership,
    )
    scope = await restarted.bind_chat(
        "ws_test123",
        "chat_destination1",
        [item.identity()],
    )

    assert scope.references[0].annotation == item.annotation
    assert scope.references[0].local_path is not None
    assert scope.references[0].local_path.read_text() == snapshot

    await restarted.fork_chat(
        "ws_test123",
        "chat_destination1",
        "chat_annotation_fork",
        [item.identity()],
    )
    fork_scope = await restarted.bind_chat(
        "ws_test123",
        "chat_annotation_fork",
        [item.identity()],
    )
    assert fork_scope.references[0].annotation == item.annotation
    assert fork_scope.references[0].local_path is not None
    assert fork_scope.references[0].local_path.read_text() == snapshot


@pytest.mark.asyncio
async def test_conversation_catalog_is_current_user_runtime_wide_and_bounded(
    tmp_path: Path,
) -> None:
    calls: list[tuple[str | None, int]] = []

    async def catalog(
        query: str | None,
        limit: int,
    ) -> list[ScratchpadConversationCandidate]:
        calls.append((query, limit))
        return [
            ScratchpadConversationCandidate(
                chat_id="chat_otherworkspace",
                title="Architecture review",
                workspace_id="ws_other123",
                workspace_label="other-project",
            )
        ]

    async def snapshot(
        _workspace_id: str,
        _source_chat_id: str,
    ) -> ScratchpadConversationSnapshot:
        return ScratchpadConversationSnapshot(display_name="Chat", content=b"chat")

    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        conversation_snapshot_resolver=snapshot,
        conversation_catalog_resolver=catalog,
    )

    items = await service.list_conversations(
        "ws_test123",
        query="  architecture  ",
        limit=25,
    )
    providers = await service.list_provider_availability("ws_test123")

    assert calls == [("architecture", 25)]
    assert items[0].workspace_id == "ws_other123"
    assert next(p for p in providers if p.provider_id == "conversation").available is True

    with pytest.raises(ScratchpadError) as exc_info:
        await service.list_conversations("ws_test123", query="\n", limit=25)
    assert exc_info.value.code == "scratchpad_invalid_conversation_query"


@pytest.mark.asyncio
async def test_conversation_snapshot_allows_another_workspace_on_the_same_runtime(
    tmp_path: Path,
) -> None:
    resolver_called = False

    async def current_user() -> str:
        return "user-1"

    async def chat_ownership(_chat_id: str) -> tuple[str, str]:
        return "user-1", "ws_other123"

    async def resolve_snapshot(
        _workspace_id: str,
        _source_chat_id: str,
    ) -> ScratchpadConversationSnapshot:
        nonlocal resolver_called
        resolver_called = True
        return ScratchpadConversationSnapshot(
            display_name="Private chat",
            content=b"should not be read",
        )

    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        current_user_resolver=current_user,
        chat_ownership_resolver=chat_ownership,
        conversation_snapshot_resolver=resolve_snapshot,
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_converse2")

    item = await service.stage_conversation(
        "ws_test123",
        draft.draft_id,
        source_chat_id="chat_source123",
    )

    assert item.scratch_type == ScratchType.CONVERSATION
    assert resolver_called is True


@pytest.mark.asyncio
async def test_conversation_snapshot_rejects_another_user_on_the_same_runtime(
    tmp_path: Path,
) -> None:
    resolver_called = False

    async def current_user() -> str:
        return "user-1"

    async def chat_ownership(_chat_id: str) -> tuple[str, str]:
        return "user-2", "ws_other123"

    async def resolve_snapshot(
        _workspace_id: str,
        _source_chat_id: str,
    ) -> ScratchpadConversationSnapshot:
        nonlocal resolver_called
        resolver_called = True
        return ScratchpadConversationSnapshot(
            display_name="Private chat",
            content=b"should not be read",
        )

    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        current_user_resolver=current_user,
        chat_ownership_resolver=chat_ownership,
        conversation_snapshot_resolver=resolve_snapshot,
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_converse5")

    with pytest.raises(ScratchpadError) as exc_info:
        await service.stage_conversation(
            "ws_test123",
            draft.draft_id,
            source_chat_id="chat_source123",
        )

    assert exc_info.value.code == "scratchpad_forbidden"
    assert resolver_called is False


@pytest.mark.asyncio
async def test_conversation_snapshot_obeys_local_content_quota(tmp_path: Path) -> None:
    async def chat_ownership(_chat_id: str) -> tuple[str, str]:
        return "local-runtime", "ws_test123"

    async def resolve_snapshot(
        _workspace_id: str,
        _source_chat_id: str,
    ) -> ScratchpadConversationSnapshot:
        return ScratchpadConversationSnapshot(
            display_name="Large chat",
            content=b"too-large",
        )

    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        limits=ScratchpadLimits(
            max_item_bytes=8,
            max_items_per_draft=20,
            max_local_bytes_per_draft=200,
        ),
        chat_ownership_resolver=chat_ownership,
        conversation_snapshot_resolver=resolve_snapshot,
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_converse3")

    with pytest.raises(ScratchpadError) as exc_info:
        await service.stage_conversation(
            "ws_test123",
            draft.draft_id,
            source_chat_id="chat_source123",
        )

    assert exc_info.value.code == "scratchpad_item_too_large"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("display_name", "media_type", "expected_suffix"),
    [
        ("clipboard-image", "image/png", ".png"),
        ("extensionless-report", "application/pdf", ".pdf"),
        (f"{'x' * 200}.pdf", "application/pdf", ".pdf"),
    ],
)
async def test_agent_visible_name_uses_media_type_suffix_without_changing_display_name(
    service: ScratchpadService,
    display_name: str,
    media_type: str,
    expected_suffix: str,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_media_suffix",
        scratch_type=ScratchType.FILE,
        display_name=display_name,
        media_type=media_type,
        chunks=_chunks(b"binary-content"),
    )

    manifest = await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_media123",
        [item.identity()],
        user_message_id="message-media-suffix",
    )
    claimed = manifest.references[item.ref_id]
    [resolved] = await service.resolve_chat_refs(
        "ws_test123",
        "chat_media123",
        [item.identity()],
    )

    assert claimed.display_name == item.display_name
    assert resolved.display_name == item.display_name
    assert resolved.local_path is not None
    assert resolved.local_path.name.endswith(expected_suffix)
    assert len(resolved.local_path.name.encode("utf-8")) <= 255


@pytest.mark.asyncio
async def test_claim_rejects_typed_reference_mismatch(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_type_mismatch",
        scratch_type=ScratchType.FILE,
        display_name="report.pdf",
        media_type="application/pdf",
        chunks=_chunks(b"pdf"),
    )

    with pytest.raises(ScratchpadError) as exc:
        await service.claim(
            draft.draft_id,
            "ws_test123",
            "chat_test123",
            [ScratchRefInput(scratch_type=ScratchType.PASTE, ref_id=item.ref_id)],
            user_message_id="message-mismatch",
        )

    assert exc.value.code == "scratch_reference_mismatch"


@pytest.mark.asyncio
async def test_abandon_is_soft_and_idempotent(service: ScratchpadService) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_abandon_paste",
        scratch_type=ScratchType.PASTE,
        display_name="pasted-text.txt",
        media_type="text/plain",
        chunks=_chunks(b"long pasted text"),
    )
    blob = scratchpad_draft_item_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        item.ref_id,
    )

    abandoned = await service.abandon(
        "ws_test123",
        draft.draft_id,
        item.ref_id,
    )
    abandoned_again = await service.abandon(
        "ws_test123",
        draft.draft_id,
        item.ref_id,
    )

    assert abandoned_again == abandoned
    assert abandoned.state == ScratchItemState.ABANDONED
    assert blob.read_bytes() == b"long pasted text"


@pytest.mark.asyncio
async def test_restore_is_metadata_only_and_idempotent(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_restore_paste",
        scratch_type=ScratchType.PASTE,
        display_name="pasted-text.txt",
        media_type="text/plain",
        chunks=_chunks(b"restorable pasted text"),
    )
    blob = scratchpad_draft_item_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        item.ref_id,
    )
    before = blob.stat()

    already_open = await service.restore("ws_test123", draft.draft_id, item.ref_id)
    assert already_open == item

    await service.abandon("ws_test123", draft.draft_id, item.ref_id)
    restored = await service.restore("ws_test123", draft.draft_id, item.ref_id)
    restored_again = await service.restore("ws_test123", draft.draft_id, item.ref_id)

    after = blob.stat()
    assert restored.state == ScratchItemState.OPEN
    assert restored_again == restored
    assert restored.target == item.target
    assert (after.st_ino, after.st_size, after.st_mtime_ns) == (
        before.st_ino,
        before.st_size,
        before.st_mtime_ns,
    )
    assert blob.read_bytes() == b"restorable pasted text"


@pytest.mark.asyncio
async def test_restore_rejects_pending_and_finalized_claims(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_restore_claimed",
        scratch_type=ScratchType.FILE,
        display_name="claimed.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"claimed"),
    )
    await service.claim(
        draft.draft_id,
        "ws_test123",
        "chat_restore123",
        [item.identity()],
        user_message_id="message-restore-pending",
    )

    with pytest.raises(ScratchpadError) as pending_exc:
        await service.restore("ws_test123", draft.draft_id, item.ref_id)
    assert pending_exc.value.code == "scratchpad_reference_claimed"

    await service.finalize_claim(
        draft.draft_id,
        "ws_test123",
        "chat_restore123",
        [item.identity()],
        user_message_id="message-restore-pending",
    )
    with pytest.raises(ScratchpadError) as claimed_exc:
        await service.restore("ws_test123", draft.draft_id, item.ref_id)
    assert claimed_exc.value.code == "scratchpad_reference_claimed"


@pytest.mark.asyncio
async def test_failed_upload_only_discards_active_transaction(tmp_path: Path) -> None:
    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        limits=ScratchpadLimits(
            max_item_bytes=4,
            max_items_per_draft=1,
            max_local_bytes_per_draft=4,
        ),
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")

    with pytest.raises(ScratchpadError) as exc:
        await service.stage_local(
            "ws_test123",
            draft.draft_id,
            upload_id="upload_too_large",
            scratch_type=ScratchType.FILE,
            display_name="too-large.bin",
            media_type="application/octet-stream",
            chunks=_chunks(b"123", b"45"),
        )

    assert exc.value.code == "scratchpad_item_too_large"
    assert (
        list(
            scratchpad_draft_transactions_dir(
                service.data_root,
                "ws_test123",
                draft.draft_id,
            ).glob("*.part")
        )
        == []
    )
    manifest = await service.get_draft("ws_test123", draft.draft_id)
    assert manifest.items == {}
    assert scratchpad_draft_manifest_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
    ).is_file()
    retried = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_too_large",
        scratch_type=ScratchType.FILE,
        display_name="too-large.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"1234"),
        expected_size=4,
    )
    assert retried.target.size_bytes == 4


@pytest.mark.asyncio
async def test_upload_preflight_does_not_consume_body_or_create_missing_draft(
    tmp_path: Path,
) -> None:
    service = ScratchpadService(tmp_path / "data", workspace_store=_WorkspaceStore())
    consumed = False

    async def body():
        nonlocal consumed
        consumed = True
        yield b"must-not-be-read"

    with pytest.raises(ScratchpadError) as exc:
        await service.stage_local(
            "ws_test123",
            "draft_missing12",
            upload_id="upload_missing_draft",
            scratch_type=ScratchType.FILE,
            display_name="missing.bin",
            media_type="application/octet-stream",
            chunks=body(),
            expected_size=16,
        )

    assert exc.value.code == "scratchpad_draft_not_found"
    assert consumed is False
    assert not scratchpad_draft_dir(
        service.data_root,
        "ws_test123",
        "draft_missing12",
    ).exists()


@pytest.mark.asyncio
async def test_full_draft_rejects_upload_before_consuming_body(tmp_path: Path) -> None:
    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        limits=ScratchpadLimits(
            max_item_bytes=8,
            max_items_per_draft=1,
            max_local_bytes_per_draft=8,
        ),
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_item_first",
        scratch_type=ScratchType.FILE,
        display_name="first.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"a"),
    )
    consumed = False

    async def body():
        nonlocal consumed
        consumed = True
        yield b"x"

    with pytest.raises(ScratchpadError) as exc:
        await service.stage_local(
            "ws_test123",
            draft.draft_id,
            upload_id="upload_item_limit",
            scratch_type=ScratchType.FILE,
            display_name="extra.bin",
            media_type="application/octet-stream",
            chunks=body(),
            expected_size=1,
        )

    assert exc.value.code == "scratchpad_draft_item_limit"
    assert consumed is False


@pytest.mark.asyncio
async def test_parallel_uploads_are_serialized_and_share_durable_quota(
    tmp_path: Path,
) -> None:
    limits = ScratchpadLimits(
        max_item_bytes=5,
        max_items_per_draft=2,
        max_local_bytes_per_draft=5,
    )
    first = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        limits=limits,
    )
    second = ScratchpadService(
        first.data_root,
        workspace_store=_WorkspaceStore(),
        limits=limits,
    )
    draft = await first.create_draft("ws_test123", draft_id="draft_12345678")
    active_streams = 0
    max_active_streams = 0
    consumed_streams = 0

    async def body(value: bytes):
        nonlocal active_streams, max_active_streams, consumed_streams
        consumed_streams += 1
        active_streams += 1
        max_active_streams = max(max_active_streams, active_streams)
        try:
            await asyncio.sleep(0.05)
            yield value
        finally:
            active_streams -= 1

    async def upload(service: ScratchpadService, name: str):
        return await service.stage_local(
            "ws_test123",
            draft.draft_id,
            upload_id=f"upload_{name.removesuffix('.bin')}",
            scratch_type=ScratchType.FILE,
            display_name=name,
            media_type="application/octet-stream",
            chunks=body(b"123"),
            expected_size=3,
        )

    results = await asyncio.gather(
        upload(first, "first.bin"),
        upload(second, "second.bin"),
        return_exceptions=True,
    )

    errors = [result for result in results if isinstance(result, ScratchpadError)]
    assert len(errors) == 1
    assert errors[0].code == "scratchpad_draft_byte_limit"
    assert consumed_streams == 1
    assert max_active_streams == 1
    hydrated = await first.get_draft("ws_test123", draft.draft_id)
    assert len(hydrated.items) == 1
    assert (
        sum(
            item.target.size_bytes
            for item in hydrated.items.values()
            if hasattr(item.target, "size_bytes")
        )
        == 3
    )


@pytest.mark.asyncio
async def test_cancelled_upload_discards_transaction_and_can_retry(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    started = asyncio.Event()
    never = asyncio.Event()

    async def interrupted_body():
        yield b"partial"
        started.set()
        await never.wait()

    task = asyncio.create_task(
        service.stage_local(
            "ws_test123",
            draft.draft_id,
            upload_id="upload_cancel_retry",
            scratch_type=ScratchType.FILE,
            display_name="cancelled.bin",
            media_type="application/octet-stream",
            chunks=interrupted_body(),
        )
    )
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert not list(
        scratchpad_draft_transactions_dir(
            service.data_root,
            "ws_test123",
            draft.draft_id,
        ).glob("*.part")
    )
    retried = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_cancel_retry",
        scratch_type=ScratchType.FILE,
        display_name="retried.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"complete"),
        expected_size=8,
    )
    assert retried.target.size_bytes == 8


@pytest.mark.asyncio
async def test_committed_upload_retry_returns_same_ref_without_consuming_quota(
    tmp_path: Path,
) -> None:
    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        limits=ScratchpadLimits(
            max_item_bytes=7,
            max_items_per_draft=1,
            max_local_bytes_per_draft=7,
        ),
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    options = {
        "upload_id": "upload_ambiguous_retry",
        "scratch_type": ScratchType.FILE,
        "display_name": "report.bin",
        "media_type": "application/octet-stream",
        "expected_size": 7,
    }

    committed = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        chunks=_chunks(b"payload"),
        **options,
    )
    retried = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        chunks=_chunks(b"pay", b"load"),
        **options,
    )

    assert retried == committed
    hydrated = await service.get_draft("ws_test123", draft.draft_id)
    assert list(hydrated.items) == [committed.ref_id]
    assert hydrated.items[committed.ref_id].upload_id == "upload_ambiguous_retry"
    assert (
        len(
            list(
                scratchpad_draft_item_path(
                    service.data_root,
                    "ws_test123",
                    draft.draft_id,
                    committed.ref_id,
                ).parent.glob("*.blob")
            )
        )
        == 1
    )


@pytest.mark.asyncio
async def test_upload_id_reuse_rejects_metadata_and_content_conflicts(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    committed = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_conflict_check",
        scratch_type=ScratchType.FILE,
        display_name="report.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"payload"),
        expected_size=7,
    )

    body_consumed = False

    async def conflicting_metadata_body():
        nonlocal body_consumed
        body_consumed = True
        yield b"payload"

    with pytest.raises(ScratchpadError) as metadata_exc:
        await service.stage_local(
            "ws_test123",
            draft.draft_id,
            upload_id="upload_conflict_check",
            scratch_type=ScratchType.FILE,
            display_name="different.bin",
            media_type="application/octet-stream",
            chunks=conflicting_metadata_body(),
            expected_size=7,
        )
    assert metadata_exc.value.code == "scratchpad_upload_idempotency_conflict"
    assert body_consumed is False

    with pytest.raises(ScratchpadError) as content_exc:
        await service.stage_local(
            "ws_test123",
            draft.draft_id,
            upload_id="upload_conflict_check",
            scratch_type=ScratchType.FILE,
            display_name="report.bin",
            media_type="application/octet-stream",
            chunks=_chunks(b"PAYLOAD"),
            expected_size=7,
        )
    assert content_exc.value.code == "scratchpad_upload_idempotency_conflict"
    hydrated = await service.get_draft("ws_test123", draft.draft_id)
    assert list(hydrated.items) == [committed.ref_id]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "upload_id",
    ["short", "upload.with-dot", " upload_with_space", "x" * 101],
)
async def test_upload_id_is_bounded_and_url_safe(
    service: ScratchpadService,
    upload_id: str,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    body_consumed = False

    async def body():
        nonlocal body_consumed
        body_consumed = True
        yield b"payload"

    with pytest.raises(ScratchpadError) as exc:
        await service.stage_local(
            "ws_test123",
            draft.draft_id,
            upload_id=upload_id,
            scratch_type=ScratchType.FILE,
            display_name="report.bin",
            media_type="application/octet-stream",
            chunks=body(),
        )
    assert exc.value.code == "scratchpad_invalid_upload_id"
    assert body_consumed is False


@pytest.mark.asyncio
@pytest.mark.parametrize("blob_already_installed", [False, True])
async def test_restart_recovers_durable_upload_commit_transaction(
    tmp_path: Path,
    blob_already_installed: bool,
) -> None:
    service = ScratchpadService(tmp_path / "data", workspace_store=_WorkspaceStore())
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    payload = b"completed-before-restart"
    sha256 = hashlib.sha256(payload).hexdigest()
    ref_id = "ref_restart1234"
    item = ScratchDraftItem(
        scratch_type=ScratchType.FILE,
        ref_id=ref_id,
        token=f"scratch:file:{ref_id}",
        provider_id="local",
        display_name="recovered.bin",
        upload_id="upload_restart_recovery",
        target=LocalContentTarget(
            content_id=f"sha256:{sha256}",
            media_type="application/octet-stream",
            size_bytes=len(payload),
            sha256=sha256,
        ),
    )
    transaction = ScratchUploadTransaction(
        workspace_id="ws_test123",
        draft_id=draft.draft_id,
        item=item,
    )
    service.manifests.save_upload_transaction(transaction)
    if blob_already_installed:
        pending_path = scratchpad_draft_item_path(
            service.data_root,
            "ws_test123",
            draft.draft_id,
            ref_id,
        )
    else:
        from local_runtime.scratchpad.file_layout import scratchpad_transaction_path

        pending_path = scratchpad_transaction_path(
            service.data_root,
            "ws_test123",
            draft.draft_id,
            ref_id,
        )
    pending_path.write_bytes(payload)

    restarted = ScratchpadService(
        service.data_root,
        workspace_store=_WorkspaceStore(),
    )
    hydrated = await restarted.get_draft("ws_test123", draft.draft_id)

    assert hydrated.items[ref_id] == item
    committed = scratchpad_draft_item_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        ref_id,
    )
    assert committed.read_bytes() == payload
    retried = await restarted.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_restart_recovery",
        scratch_type=ScratchType.FILE,
        display_name="recovered.bin",
        media_type="application/octet-stream",
        chunks=_chunks(payload),
        expected_size=len(payload),
    )
    assert retried == item
    assert len((await restarted.get_draft("ws_test123", draft.draft_id)).items) == 1
    transaction_dir = scratchpad_draft_transactions_dir(
        service.data_root,
        "ws_test123",
        draft.draft_id,
    )
    assert not list(transaction_dir.glob("ref_*.json"))
    assert not list(transaction_dir.glob("ref_*.part"))


@pytest.mark.asyncio
async def test_restart_recovers_conversation_transaction_without_upload_id(
    tmp_path: Path,
) -> None:
    from local_runtime.scratchpad.file_layout import scratchpad_transaction_path

    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_converse4")
    payload = b"# Previous conversation\n"
    sha256 = hashlib.sha256(payload).hexdigest()
    ref_id = "ref_converse456"
    item = ScratchDraftItem(
        scratch_type=ScratchType.CONVERSATION,
        ref_id=ref_id,
        token=f"scratch:conversation:{ref_id}",
        provider_id="conversation",
        display_name="Recovered conversation",
        target=LocalContentTarget(
            content_id=f"sha256:{sha256}",
            media_type="text/markdown",
            size_bytes=len(payload),
            sha256=sha256,
        ),
    )
    service.manifests.save_upload_transaction(
        ScratchUploadTransaction(
            workspace_id="ws_test123",
            draft_id=draft.draft_id,
            item=item,
        )
    )
    scratchpad_transaction_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        ref_id,
    ).write_bytes(payload)

    restarted = ScratchpadService(
        service.data_root,
        workspace_store=_WorkspaceStore(),
    )
    hydrated = await restarted.get_draft("ws_test123", draft.draft_id)

    assert hydrated.items[ref_id] == item
    assert scratchpad_draft_item_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        ref_id,
    ).read_bytes() == payload


@pytest.mark.asyncio
async def test_restart_discards_only_orphaned_uncommitted_part(tmp_path: Path) -> None:
    from local_runtime.scratchpad.file_layout import scratchpad_transaction_path

    service = ScratchpadService(tmp_path / "data", workspace_store=_WorkspaceStore())
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    orphan = scratchpad_transaction_path(
        service.data_root,
        "ws_test123",
        draft.draft_id,
        "ref_orphan12345",
    )
    orphan.write_bytes(b"interrupted")

    restarted = ScratchpadService(
        service.data_root,
        workspace_store=_WorkspaceStore(),
    )
    hydrated = await restarted.get_draft("ws_test123", draft.draft_id)

    assert hydrated.items == {}
    assert not orphan.exists()


@pytest.mark.asyncio
async def test_draft_and_chat_operations_enforce_current_owner_and_workspace(
    tmp_path: Path,
) -> None:
    identity = {"user_id": "user-a"}
    chats = {
        "chat_owned123": ("user-a", "ws_test123"),
        "chat_other123": ("user-b", "ws_test123"),
        "chat_wrongws12": ("user-a", "ws_other123"),
    }

    async def current_user() -> str:
        return identity["user_id"]

    async def chat_ownership(chat_id: str) -> tuple[str, str]:
        try:
            return chats[chat_id]
        except KeyError as exc:
            raise LookupError(chat_id) from exc

    service = ScratchpadService(
        tmp_path / "data",
        workspace_store=_WorkspaceStore(),
        current_user_resolver=current_user,
        chat_ownership_resolver=chat_ownership,
    )
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    assert draft.owner_id == "user-a"

    identity["user_id"] = "user-b"
    with pytest.raises(ScratchpadError) as exc:
        await service.get_draft("ws_test123", draft.draft_id)
    assert exc.value.code == "scratchpad_forbidden"
    with pytest.raises(ScratchpadError) as exc:
        await service.stage_local(
            "ws_test123",
            draft.draft_id,
            upload_id="upload_owned_file",
            scratch_type=ScratchType.FILE,
            display_name="owned.bin",
            media_type="application/octet-stream",
            chunks=_chunks(b"owned"),
            expected_size=5,
        )
    assert exc.value.code == "scratchpad_forbidden"

    identity["user_id"] = "user-a"
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_owned_file",
        scratch_type=ScratchType.FILE,
        display_name="owned.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"owned"),
        expected_size=5,
    )
    await service.abandon("ws_test123", draft.draft_id, item.ref_id)
    identity["user_id"] = "user-b"
    with pytest.raises(ScratchpadError) as exc:
        await service.restore("ws_test123", draft.draft_id, item.ref_id)
    assert exc.value.code == "scratchpad_forbidden"
    identity["user_id"] = "user-a"
    await service.restore("ws_test123", draft.draft_id, item.ref_id)

    with pytest.raises(ScratchpadError) as exc:
        await service.claim(
            draft.draft_id,
            "ws_test123",
            "chat_other123",
            [item.identity()],
            user_message_id="message-other-owner",
        )
    assert exc.value.code == "scratchpad_forbidden"

    with pytest.raises(ScratchpadError) as exc:
        await service.claim(
            draft.draft_id,
            "ws_test123",
            "chat_wrongws12",
            [item.identity()],
            user_message_id="message-wrong-workspace",
        )
    assert exc.value.code == "scratchpad_workspace_mismatch"

    claimed = await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_owned123",
        [item.identity()],
        user_message_id="message-owned",
    )
    assert claimed.owner_id == "user-a"

    identity["user_id"] = "user-b"
    with pytest.raises(ScratchpadError) as exc:
        await service.bind_chat(
            "ws_test123",
            "chat_owned123",
            [item.identity()],
        )
    assert exc.value.code == "scratchpad_forbidden"


@pytest.mark.asyncio
async def test_large_file_validation_does_not_block_event_loop(
    service: ScratchpadService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_large_file",
        scratch_type=ScratchType.FILE,
        display_name="large.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"content"),
        expected_size=7,
    )
    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_test123",
        [item.identity()],
        user_message_id="message-large-file",
    )
    original_hash = content_files.sha256_file

    def slow_hash(path: Path) -> str:
        import time

        time.sleep(0.1)
        return original_hash(path)

    monkeypatch.setattr(content_files, "sha256_file", slow_hash)
    order: list[str] = []

    async def bind() -> None:
        await service.bind_chat(
            "ws_test123",
            "chat_test123",
            [item.identity()],
        )
        order.append("bind")

    async def tick() -> None:
        await asyncio.sleep(0.02)
        order.append("tick")

    await asyncio.gather(bind(), tick())

    assert order == ["tick", "bind"]


@pytest.mark.asyncio
async def test_fork_chat_copies_only_requested_references(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    kept = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_fork_kept",
        scratch_type=ScratchType.FILE,
        display_name="kept.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"kept"),
    )
    omitted = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_fork_omitted",
        scratch_type=ScratchType.FILE,
        display_name="later.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"later"),
    )
    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_source123",
        [kept.identity(), omitted.identity()],
        user_message_id="message-fork-source",
    )

    forked = await service.fork_chat(
        "ws_test123",
        "chat_source123",
        "chat_target123",
        [kept.identity()],
    )

    assert list(forked.references) == [kept.ref_id]
    [resolved] = await service.resolve_chat_refs(
        "ws_test123",
        "chat_target123",
        [kept.identity()],
    )
    assert resolved.local_path is not None
    assert resolved.local_path.read_bytes() == b"kept"


@pytest.mark.asyncio
async def test_prepare_fork_chat_requires_an_unpublished_target(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_prepare_fork",
        scratch_type=ScratchType.FILE,
        display_name="prepared.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"prepared"),
    )
    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_source123",
        [item.identity()],
        user_message_id="message-prepare-fork",
    )

    ownership = {"chat_source123": ("local-runtime", "ws_test123")}

    async def resolve_ownership(chat_id: str) -> tuple[str, str]:
        try:
            return ownership[chat_id]
        except KeyError as exc:
            raise LookupError(chat_id) from exc

    guarded = ScratchpadService(
        service.data_root,
        workspace_store=_WorkspaceStore(),
        chat_ownership_resolver=resolve_ownership,
    )
    prepared = await guarded.prepare_fork_chat(
        "ws_test123",
        "chat_source123",
        "chat_target123",
        [item.identity()],
    )

    assert list(prepared.references) == [item.ref_id]
    ownership["chat_target123"] = ("local-runtime", "ws_test123")
    [resolved] = await guarded.resolve_chat_refs(
        "ws_test123",
        "chat_target123",
        [item.identity()],
    )
    assert resolved.local_path is not None
    assert resolved.local_path.read_bytes() == b"prepared"

    with pytest.raises(ScratchpadError) as exc:
        await guarded.prepare_fork_chat(
            "ws_test123",
            "chat_source123",
            "chat_target123",
            [item.identity()],
        )
    assert exc.value.code == "scratchpad_fork_target_exists"


@pytest.mark.asyncio
async def test_pending_claim_blocks_competitor_and_absent_message_rolls_back(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_claim_exclusive",
        scratch_type=ScratchType.FILE,
        display_name="exclusive.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"exclusive"),
    )

    await service.claim(
        draft.draft_id,
        "ws_test123",
        "chat_original",
        [item.identity()],
        user_message_id="turn-original",
    )

    persisted_draft = service.manifests.load_draft("ws_test123", draft.draft_id)
    assert persisted_draft is not None
    assert persisted_draft.items[item.ref_id].state == ScratchItemState.OPEN
    assert service.manifests.load_chat("ws_test123", "chat_original") is None
    assert list(
        scratchpad_draft_transactions_dir(
            service.data_root,
            "ws_test123",
            draft.draft_id,
        ).glob("claim_*.json")
    )

    restarted = ScratchpadService(service.data_root, workspace_store=_WorkspaceStore())
    with pytest.raises(ScratchpadError) as exc:
        await restarted.claim(
            draft.draft_id,
            "ws_test123",
            "chat_competing",
            [item.identity()],
            user_message_id="turn-competing",
        )
    assert exc.value.code == "scratchpad_reference_claimed"

    seen: list[tuple[str, str, str]] = []

    async def message_exists(workspace_id: str, chat_id: str, message_id: str) -> bool:
        seen.append((workspace_id, chat_id, message_id))
        return False

    assert await restarted.recover_pending_claims(message_exists) == (0, 1)
    assert seen == [("ws_test123", "chat_original", "turn-original")]
    rolled_back = restarted.manifests.load_draft("ws_test123", draft.draft_id)
    assert rolled_back is not None
    assert rolled_back.items[item.ref_id].state == ScratchItemState.OPEN
    assert not list(
        scratchpad_draft_transactions_dir(
            service.data_root,
            "ws_test123",
            draft.draft_id,
        ).glob("claim_*.json")
    )

    competing = await restarted.claim(
        draft.draft_id,
        "ws_test123",
        "chat_competing",
        [item.identity()],
        user_message_id="turn-competing",
    )
    assert item.ref_id in competing.references


@pytest.mark.asyncio
async def test_rollback_preserves_prior_claim_and_reference_metadata(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_claim_prior",
        scratch_type=ScratchType.FILE,
        display_name="prior.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"prior"),
    )
    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_original",
        [item.identity()],
        user_message_id="turn-prior",
    )
    prior_draft = service.manifests.load_draft("ws_test123", draft.draft_id)
    prior_chat = service.manifests.load_chat("ws_test123", "chat_original")
    assert prior_draft is not None and prior_chat is not None

    await service.claim(
        draft.draft_id,
        "ws_test123",
        "chat_original",
        [item.identity()],
        user_message_id="turn-uncommitted",
    )
    await service.rollback_claim(
        draft.draft_id,
        "ws_test123",
        "chat_original",
        [item.identity()],
        user_message_id="turn-uncommitted",
    )

    assert service.manifests.load_draft("ws_test123", draft.draft_id) == prior_draft
    assert service.manifests.load_chat("ws_test123", "chat_original") == prior_chat


@pytest.mark.asyncio
async def test_committed_message_recovers_finalize_interrupted_after_draft_save(
    service: ScratchpadService,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_12345678")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_claim_journal",
        scratch_type=ScratchType.FILE,
        display_name="journal.bin",
        media_type="application/octet-stream",
        chunks=_chunks(b"journal"),
    )
    await service.claim(
        draft.draft_id,
        "ws_test123",
        "chat_original",
        [item.identity()],
        user_message_id="turn-original",
    )

    def fail_chat_save(_manifest) -> None:
        raise OSError("simulated crash after the draft commit")

    monkeypatch.setattr(service.manifests, "save_chat", fail_chat_save)
    with pytest.raises(OSError, match="simulated crash"):
        await service.finalize_claim(
            draft.draft_id,
            "ws_test123",
            "chat_original",
            [item.identity()],
            user_message_id="turn-original",
        )

    persisted_draft = service.manifests.load_draft("ws_test123", draft.draft_id)
    assert persisted_draft is not None
    assert persisted_draft.items[item.ref_id].claimed_chat_id == "chat_original"
    assert service.manifests.load_chat("ws_test123", "chat_original") is None

    restarted = ScratchpadService(service.data_root, workspace_store=_WorkspaceStore())

    async def message_exists(_workspace_id: str, _chat_id: str, message_id: str) -> bool:
        return message_id == "turn-original"

    assert await restarted.recover_pending_claims(message_exists) == (1, 0)
    repaired_chat = restarted.manifests.load_chat("ws_test123", "chat_original")
    repaired_draft = restarted.manifests.load_draft("ws_test123", draft.draft_id)
    assert repaired_chat is not None and item.ref_id in repaired_chat.references
    assert repaired_draft is not None
    assert repaired_draft.items[item.ref_id].claimed_chat_id == "chat_original"
    assert not list(
        scratchpad_draft_transactions_dir(
            service.data_root,
            "ws_test123",
            draft.draft_id,
        ).glob("claim_*.json")
    )


@pytest.mark.asyncio
async def test_fork_preserves_a_legacy_published_reference(
    service: ScratchpadService,
) -> None:
    draft = await service.create_draft("ws_test123", draft_id="draft_legacy123")
    item = await service.stage_local(
        "ws_test123",
        draft.draft_id,
        upload_id="upload_legacy_published",
        scratch_type=ScratchType.FILE,
        display_name="published.txt",
        media_type="text/plain",
        chunks=_chunks(b"published"),
    )
    await _claim_and_finalize(
        service,
        draft.draft_id,
        "chat_source123",
        [item.identity()],
        user_message_id="turn-published",
    )
    source = service.manifests.load_chat("ws_test123", "chat_source123")
    assert source is not None
    legacy = source.references[item.ref_id].model_copy(
        update={"state": ScratchItemState.PUBLISHED}
    )
    service.manifests.save_chat(
        source.model_copy(update={"references": {item.ref_id: legacy}})
    )

    forked = await service.fork_chat(
        "ws_test123",
        "chat_source123",
        "chat_target123",
        [item.identity()],
    )

    copied = forked.references[item.ref_id]
    assert copied.state == ScratchItemState.PUBLISHED
    assert copied.agent_path is not None
    assert copied.agent_path.startswith("agent/inputs/")
    [resolved] = await service.resolve_chat_refs(
        "ws_test123",
        "chat_target123",
        [item.identity()],
    )
    assert resolved.local_path is not None
    assert resolved.local_path.read_text(encoding="utf-8") == "published"
