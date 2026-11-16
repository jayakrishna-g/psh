from __future__ import annotations

import pytest
from local_runtime.chat.turn.seed import scratch_content_part
from local_runtime.schemas.storage import (
    BuiltChatRuntime,
    TurnPersistenceInput,
)
from local_runtime.scratchpad.schema import (
    AnnotationDescriptor,
    LocalContentTarget,
    MessageAnnotationTarget,
    ScratchRef,
    ScratchType,
)
from pydantic import ValidationError


def test_internal_models_reject_extra_fields():
    with pytest.raises(ValidationError):
        TurnPersistenceInput(
            workspace_id="ws1",
            chat_id="chat1",
            mode="append",
            llm_id="llm",
            user_id="user1",
            user_message_id="msg_user",
            effective_prompt="hello",
            unexpected=True,
        )


def test_internal_models_allow_arbitrary_runtime_objects():
    runtime_object = object()

    runtime = BuiltChatRuntime(
        workspace_id="ws1",
        workspace=runtime_object,
        user_id="user1",
        client_context=runtime_object,
        composer_prefs=runtime_object,
        llm_id="llm",
        harness_mode="edit",
        agent=runtime_object,
        model=runtime_object,
        backend=runtime_object,
        permissions=[],
        capabilities=[],
        memory_repository=runtime_object,
        plan_store=runtime_object,
        instructions="system",
    )

    assert runtime.workspace is runtime_object
    assert runtime.agent is runtime_object


def test_turn_persistence_input_json_safe_dump():
    turn = TurnPersistenceInput(
        workspace_id="ws1",
        chat_id="chat1",
        mode="append",
        llm_id="llm",
        user_id="user1",
        user_message_id="msg_user",
        effective_prompt="hello",
        final_content="answer",
        content_parts=[{"type": "text", "text": "answer"}],
        usage={"input_tokens": 1, "output_tokens": 2, "total_tokens": 3},
    )

    assert turn.model_dump(mode="json")["content_parts"] == [{"type": "text", "text": "answer"}]


def test_annotation_content_part_preserves_manifest_authoritative_metadata():
    digest = "a" * 64
    item = ScratchRef.create(
        scratch_type=ScratchType.ANNOTATION,
        ref_id="ref_annotation1",
        provider_id="annotation",
        display_name="Comment on message",
        target=LocalContentTarget(
            content_id=f"sha256:{digest}",
            media_type="text/markdown",
            size_bytes=42,
            sha256=digest,
        ),
        annotation=AnnotationDescriptor(
            comment="Correct this claim.",
            target=MessageAnnotationTarget(
                chat_id="chat_12345678",
                message_id="message_12345678",
                role="assistant",
                selection_start=2,
                selection_end=12,
            ),
            quote_sha256=digest,
            quote_preview="wrong claim",
        ),
    )

    part = scratch_content_part(item, order=3)

    assert part["scratch_type"] == "annotation"
    assert part["order"] == 3
    assert part["annotation"]["comment"] == "Correct this claim."
    assert part["annotation"]["target"]["message_id"] == "message_12345678"
