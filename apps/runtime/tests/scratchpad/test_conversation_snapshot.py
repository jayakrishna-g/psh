from __future__ import annotations

import hashlib
from datetime import UTC, datetime

import pytest
from local_runtime.scratchpad.conversation_snapshot import render_conversation_snapshot
from local_runtime.scratchpad.schema import LocalContentTarget, ScratchRef, ScratchType
from cairnly_sdk.chat import ScratchRefPart


@pytest.mark.parametrize("persisted_part", [False, True])
def test_conversation_snapshot_keeps_visible_turns_and_deauthorizes_nested_refs(
    persisted_part: bool,
) -> None:
    digest = hashlib.sha256(b"report").hexdigest()
    reference = ScratchRef.create(
        scratch_type=ScratchType.FILE,
        ref_id="ref_nested1234",
        provider_id="local",
        display_name='report "final".pdf',
        target=LocalContentTarget(
            content_id=f"sha256:{digest}",
            media_type="application/pdf",
            size_bytes=6,
            sha256=digest,
        ),
    )
    part = reference.model_dump(mode="json")
    if persisted_part:
        # The durable Chat content-part contract includes an order field.
        part = ScratchRefPart.model_validate({**part, "order": 1}).model_dump(mode="json")
    content = render_conversation_snapshot(
        'Roadmap "review"',
        [
            {
                "role": "system",
                "content": "Internal compaction summary",
                "content_parts": None,
                "created_at": "2026-08-20T12:30:00+00:00",
            },
            {
                "role": "user",
                "content": f"Review {reference.token}",
                "content_parts": [part],
                "created_at": "2026-08-20T12:00:00+00:00",
            },
            {
                "role": "assistant",
                "content": "I reviewed it.\n\n    indented_code()",
                "content_parts": [{"type": "tool-call", "args": "secret"}],
                "created_at": "2026-08-20T12:05:00+00:00",
            },
        ],
        started_at=datetime(2026, 8, 20, 11, 55, tzinfo=UTC),
        workspace_path='/projects/roadmap "2026"',
    ).decode("utf-8")

    assert '- Title: "Roadmap \\"review\\""' in content
    assert '- Started at: "2026-08-20T11:55:00+00:00"' in content
    assert '- Last message at: "2026-08-20T12:05:00+00:00"' in content
    assert '- Workspace path: "/projects/roadmap \\"2026\\""' in content
    assert 'Review [Attached context: "report \\"final\\".pdf"]' in content
    assert reference.token not in content
    assert "## User" in content
    assert "## Cairnly" in content
    assert "    indented_code()" in content
    assert "Internal compaction summary" not in content
    assert "tool-call" not in content


def test_empty_conversation_snapshot_is_still_readable() -> None:
    content = render_conversation_snapshot(
        "Untitled conversation",
        [],
        started_at="2026-08-20T11:55:00Z",
        workspace_path="/projects/empty",
    ).decode("utf-8")

    assert "- Last message at: Not available" in content
    assert "(This conversation has no messages.)" in content
