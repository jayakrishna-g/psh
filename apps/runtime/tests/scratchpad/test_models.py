from __future__ import annotations

import hashlib
from collections.abc import Callable

import pytest
from local_runtime.scratchpad.schema import (
    AnnotationDescriptor,
    DiffAnnotationTarget,
    ExternalContentTarget,
    FileAnnotationTarget,
    LocalContentTarget,
    LocalPathTarget,
    MessageAnnotationTarget,
    ScratchRef,
    ScratchType,
    format_scratch_token,
    parse_scratch_token,
)
from pydantic import ValidationError


def _local_target() -> LocalContentTarget:
    digest = hashlib.sha256(b"hello").hexdigest()
    return LocalContentTarget(
        content_id=f"sha256:{digest}",
        media_type="text/plain",
        size_bytes=5,
        sha256=digest,
    )


@pytest.mark.parametrize("scratch_type", list(ScratchType))
def test_typed_token_round_trip(scratch_type: ScratchType) -> None:
    ref_id = "ref_12345678"
    token = format_scratch_token(scratch_type, ref_id)

    parsed = parse_scratch_token(token)

    assert parsed.scratch_type == scratch_type
    assert parsed.ref_id == ref_id
    assert parsed.token == token


@pytest.mark.parametrize(
    "token",
    [
        "scratch:ref_12345678",
        "scratch:unknown:ref_12345678",
        "scratch:file:../../etc/passwd",
        "prefix:scratch:file:ref_12345678",
    ],
)
def test_token_parser_rejects_noncanonical_text(token: str) -> None:
    with pytest.raises(ValueError):
        parse_scratch_token(token)


def test_reference_rejects_token_type_mismatch() -> None:
    with pytest.raises(ValidationError, match="scratch_reference_mismatch"):
        ScratchRef(
            scratch_type=ScratchType.FILE,
            ref_id="ref_12345678",
            token="scratch:paste:ref_12345678",
            provider_id="local",
            display_name="notes.txt",
            target=_local_target(),
        )


def test_folder_reference_requires_a_canonical_local_path_target(tmp_path) -> None:
    folder = tmp_path.resolve()
    reference = ScratchRef.create(
        scratch_type=ScratchType.FOLDER,
        ref_id="ref_12345678",
        provider_id="local",
        display_name="project",
        target=LocalPathTarget(canonical_path=str(folder)),
    )

    assert reference.token == "scratch:folder:ref_12345678"
    assert reference.target.canonical_path == str(folder)

    with pytest.raises(ValidationError, match="require a local path"):
        ScratchRef.create(
            scratch_type=ScratchType.FOLDER,
            ref_id="ref_abcdefgh",
            provider_id="local",
            display_name="project",
            target=_local_target(),
        )


def test_conversation_reference_requires_runtime_generated_markdown() -> None:
    reference = ScratchRef.create(
        scratch_type=ScratchType.CONVERSATION,
        ref_id="ref_conversation1",
        provider_id="conversation",
        display_name="Design review",
        target=_local_target().model_copy(update={"media_type": "text/markdown"}),
    )

    assert reference.token == "scratch:conversation:ref_conversation1"
    with pytest.raises(ValidationError, match="conversation provider"):
        ScratchRef.create(
            scratch_type=ScratchType.CONVERSATION,
            ref_id="ref_conversation2",
            provider_id="local",
            display_name="Design review",
            target=_local_target(),
        )


def test_annotation_targets_validate_selection_and_workspace_paths() -> None:
    message = MessageAnnotationTarget(
        chat_id="chat_12345678",
        message_id="message_12345678",
        role="user",
        selection_start=0,
        selection_end=4,
    )
    plan = MessageAnnotationTarget(
        chat_id="chat_12345678",
        message_id="plan_implementation",
        role="plan",
        selection_start=1,
        selection_end=8,
    )
    file_target = FileAnnotationTarget(
        path="src/app.ts",
        revision="sha256:abc",
        start_line=2,
        end_line=5,
    )
    diff = DiffAnnotationTarget(
        path="src/app.ts",
        comparison_ref="HEAD",
        side="additions",
        start_line=3,
        end_line=4,
        patch_sha256="b" * 64,
    )

    assert message.selection_end == 4
    assert plan.role == "plan"
    assert file_target.path == "src/app.ts"
    assert diff.side == "additions"
    with pytest.raises(ValidationError, match="workspace-relative"):
        FileAnnotationTarget(path="../secret", revision="sha256:abc")
    with pytest.raises(ValidationError, match="workspace-relative"):
        FileAnnotationTarget(path=r"C:\Users\someone\secret.txt", revision="sha256:abc")
    with pytest.raises(ValidationError, match="follow"):
        MessageAnnotationTarget(
            chat_id="chat_12345678",
            message_id="message_12345678",
            role="assistant",
            selection_start=4,
            selection_end=4,
        )


def test_non_annotation_reference_rejects_annotation_metadata() -> None:
    with pytest.raises(ValidationError, match="Only annotation references"):
        ScratchRef.create(
            scratch_type=ScratchType.FILE,
            ref_id="ref_annotwrong1",
            provider_id="local",
            display_name="notes.txt",
            target=_local_target(),
            annotation=AnnotationDescriptor(
                comment="Review this",
                target=MessageAnnotationTarget(
                    chat_id="chat_12345678",
                    message_id="message_12345678",
                    role="assistant",
                ),
                quote_sha256="a" * 64,
                quote_preview="text",
            ),
        )
    with pytest.raises(ValidationError, match="Markdown content"):
        ScratchRef.create(
            scratch_type=ScratchType.CONVERSATION,
            ref_id="ref_conversation3",
            provider_id="conversation",
            display_name="Design review",
            target=_local_target(),
        )


def test_reference_rejects_del_in_display_name() -> None:
    with pytest.raises(ValidationError, match="control characters"):
        ScratchRef.create(
            scratch_type=ScratchType.FILE,
            ref_id="ref_12345678",
            provider_id="local",
            display_name="report\x7f.pdf",
            target=_local_target(),
        )


@pytest.mark.parametrize(
    "target",
    [
        lambda: LocalContentTarget(
            content_id="sha256:12345678",
            media_type="text/plain\x7f",
            size_bytes=0,
            sha256="0" * 64,
        ),
        lambda: ExternalContentTarget(
            resource_type="doc",
            resource_id="doc\x7f1234",
        ),
        lambda: ExternalContentTarget(
            resource_type="doc",
            resource_id="doc1234",
            canonical_url="https://example.com/doc/doc1234\x7f",
        ),
    ],
)
def test_targets_reject_del_in_wire_text(target: Callable[[], object]) -> None:
    with pytest.raises(ValidationError):
        target()
