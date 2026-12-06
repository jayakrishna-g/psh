from __future__ import annotations

import pytest
from pydantic import ValidationError

from cairnly_sdk.chat.scratchpad import (
    AnnotationDescriptor,
    ExternalContentTarget,
    LocalContentTarget,
    MessageAnnotationTarget,
    ScratchReference,
    ScratchType,
    find_scratch_tokens,
    parse_scratch_token,
)


def test_every_registered_type_round_trips_through_the_canonical_token_contract() -> None:
    for scratch_type in ScratchType:
        token = f"scratch:{scratch_type.value}:ref_12345678"
        parsed = parse_scratch_token(token)

        assert parsed.scratch_type == scratch_type
        assert parsed.ref_id == "ref_12345678"
        assert parsed.token == token


def test_token_scanning_rejects_reference_id_prefixes() -> None:
    token = "scratch:folder:ref_12345678"

    assert [match[2].token for match in find_scratch_tokens(f"Use {token}")] == [token]
    assert [match[2].token for match in find_scratch_tokens(f"Use {token}extra")] == [
        f"{token}extra"
    ]


def test_reference_enforces_type_provider_and_target_as_one_contract() -> None:
    with pytest.raises(ValidationError, match="local path"):
        ScratchReference(
            scratch_type="folder",
            ref_id="ref_12345678",
            token="scratch:folder:ref_12345678",
            provider_id="local",
            display_name="Roadmap",
            target=ExternalContentTarget(
                resource_type="doc",
                resource_id="doccn1234",
            ),
        )


def test_annotation_reference_requires_typed_metadata_and_markdown_content() -> None:
    digest = "a" * 64
    descriptor = AnnotationDescriptor(
        comment="Please fix this claim.",
        target=MessageAnnotationTarget(
            chat_id="chat_12345678",
            message_id="message_12345678",
            role="assistant",
            selection_start=2,
            selection_end=12,
        ),
        quote_sha256=digest,
        quote_preview="selected text",
    )
    reference = ScratchReference.create(
        scratch_type=ScratchType.ANNOTATION,
        ref_id="ref_annotation1",
        provider_id="annotation",
        display_name="Comment on message",
        target=LocalContentTarget(
            content_id=f"sha256:{digest}",
            media_type="text/markdown",
            size_bytes=10,
            sha256=digest,
        ),
        annotation=descriptor,
    )

    assert reference.token == "scratch:annotation:ref_annotation1"
    assert reference.annotation == descriptor

    with pytest.raises(ValidationError, match="annotation metadata"):
        ScratchReference.create(
            scratch_type=ScratchType.ANNOTATION,
            ref_id="ref_annotation2",
            provider_id="annotation",
            display_name="Comment on message",
            target=reference.target,
        )


def test_plan_is_a_supported_message_annotation_role() -> None:
    target = MessageAnnotationTarget(
        chat_id="chat_12345678",
        message_id="plan_implementation",
        role="plan",
        selection_start=0,
        selection_end=4,
    )

    assert target.role == "plan"
