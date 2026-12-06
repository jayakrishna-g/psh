import pytest
from pydantic import TypeAdapter, ValidationError

from cairnly_sdk.chat.content_parts import normalize_content_parts
from cairnly_sdk.chat.scratchpad import ScratchRefInput
from cairnly_sdk.client.ws_protocol import (
    ErrorMessage,
    PromptCommittedMessage,
    PromptMessage,
    ServerMessage,
    StreamSnapshotMessage,
)


def test_prompt_message_accepts_typed_scratchpad_references() -> None:
    message = PromptMessage(
        chat_id="chat-1",
        prompt="Review scratch:file:ref_12345678",
        scratch_draft_id="draft_12345678",
        scratch_refs=[
            {"scratch_type": "file", "ref_id": "ref_12345678"},
            {"scratch_type": "folder", "ref_id": "ref_folder1234"},
            {"scratch_type": "conversation", "ref_id": "ref_converse123"},
            {"scratch_type": "annotation", "ref_id": "ref_annotation1"},
        ],
    )

    assert message.scratch_draft_id == "draft_12345678"
    assert [ref.scratch_type for ref in message.scratch_refs] == [
        "file",
        "folder",
        "conversation",
        "annotation",
    ]
    assert all(isinstance(ref, ScratchRefInput) for ref in message.scratch_refs)


@pytest.mark.parametrize(
    ("scratch_type", "ref_id"),
    [
        ("external", "ref_12345678"),
        ("file", "../secret"),
        ("file", "short"),
    ],
)
def test_prompt_message_rejects_invalid_scratchpad_references(
    scratch_type: str,
    ref_id: str,
) -> None:
    with pytest.raises(ValidationError):
        PromptMessage(
            chat_id="chat-1",
            prompt="test",
            scratch_refs=[{"scratch_type": scratch_type, "ref_id": ref_id}],
        )


def test_normalize_content_parts_preserves_live_folder_reference() -> None:
    [part] = normalize_content_parts(
        [
            {
                "type": "scratch_ref",
                "scratch_type": "folder",
                "ref_id": "ref_folder1234",
                "token": "scratch:folder:ref_folder1234",
                "provider_id": "local",
                "display_name": "Research",
                "target": {
                    "kind": "local_path",
                    "canonical_path": "/Users/test/Research",
                },
            }
        ]
    )

    assert part["scratch_type"] == "folder"
    assert part["target"]["canonical_path"] == "/Users/test/Research"


def test_normalize_content_parts_preserves_conversation_snapshot_reference() -> None:
    [part] = normalize_content_parts(
        [
            {
                "type": "scratch_ref",
                "scratch_type": "conversation",
                "ref_id": "ref_converse123",
                "token": "scratch:conversation:ref_converse123",
                "provider_id": "conversation",
                "display_name": "Architecture review",
                "target": {
                    "kind": "local_content",
                    "content_id": "sha256:" + "a" * 64,
                    "media_type": "text/markdown",
                    "size_bytes": 42,
                    "sha256": "a" * 64,
                },
            }
        ]
    )

    assert part["scratch_type"] == "conversation"
    assert part["target"]["media_type"] == "text/markdown"


def test_normalize_content_parts_preserves_annotation_metadata() -> None:
    digest = "a" * 64
    [part] = normalize_content_parts(
        [
            {
                "type": "scratch_ref",
                "scratch_type": "annotation",
                "ref_id": "ref_annotation1",
                "token": "scratch:annotation:ref_annotation1",
                "provider_id": "annotation",
                "display_name": "Comment on message",
                "target": {
                    "kind": "local_content",
                    "content_id": f"sha256:{digest}",
                    "media_type": "text/markdown",
                    "size_bytes": 42,
                    "sha256": digest,
                },
                "annotation": {
                    "comment": "Correct this claim.",
                    "target": {
                        "kind": "message",
                        "chat_id": "chat_12345678",
                        "message_id": "message_12345678",
                        "role": "assistant",
                        "selection_start": 2,
                        "selection_end": 12,
                    },
                    "quote_sha256": digest,
                    "quote_preview": "wrong claim",
                },
            }
        ]
    )

    assert part["scratch_type"] == "annotation"
    assert part["annotation"]["comment"] == "Correct this claim."
    assert part["annotation"]["target"]["message_id"] == "message_12345678"


def test_socket_error_models_preserve_scratchpad_code() -> None:
    error = ErrorMessage(
        chat_id="chat-1",
        error="Scratchpad reference mismatch",
        code="scratch_reference_mismatch",
    )
    snapshot = StreamSnapshotMessage(
        chat_id="chat-1",
        stream_id="stream-1",
        seq=1,
        status="error",
        error=error.error,
        error_code=error.code,
    )

    assert error.code == "scratch_reference_mismatch"
    assert snapshot.error_code == "scratch_reference_mismatch"


def test_prompt_committed_carries_the_durable_user_message_id() -> None:
    event = PromptCommittedMessage(
        user_message_id="user-message-1",
        submission_id="sub_1234567890abcdef",
    )

    assert event.model_dump(exclude_none=True) == {
        "type": "prompt_committed",
        "user_message_id": "user-message-1",
        "submission_id": "sub_1234567890abcdef",
    }

    # Keep the event in the public server-message protocol union so generic
    # SDK consumers do not reject the durable-acceptance boundary.
    parsed = TypeAdapter(ServerMessage).validate_python(event.model_dump())
    assert isinstance(parsed, PromptCommittedMessage)


def test_prompt_submission_digest_binds_exact_payload_but_not_the_id() -> None:
    first = PromptMessage(
        chat_id="chat-1",
        submission_id="sub_1234567890abcdef",
        prompt="Review scratch:file:ref_12345678",
        scratch_draft_id="draft_12345678",
        scratch_refs=[{"scratch_type": "file", "ref_id": "ref_12345678"}],
    )
    retry = first.model_copy(update={"submission_id": "sub_fedcba0987654321"})
    changed = first.model_copy(update={"prompt": first.prompt + " now"})

    assert retry.submission_payload_hash() == first.submission_payload_hash()
    assert changed.submission_payload_hash() != first.submission_payload_hash()
