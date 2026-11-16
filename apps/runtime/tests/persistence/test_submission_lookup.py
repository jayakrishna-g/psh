"""Finding a prompt's submission ID across a chat's whole history.

Every prompt looks its submission ID up before it is accepted, so the lookup
must stay cheap as the chat grows: it reads only the lines that name the ID,
off the event loop, and still finds it in any segment or the ledger.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.persistence.chat import message_store_lines as message_store_lines_module
from local_runtime.persistence.files import jsonl
from local_runtime.persistence.files.file_layout import chat_submission_ledger_path
from local_runtime.persistence.files.jsonl import read_jsonl_dicts_containing

from tests.persistence.test_chat_turn_persistence import (  # noqa: F401
    persistence_cleanup,
    persistence_context,
)

SUBMISSION = "sub_" + "a1" * 12


async def _commit(service, prompt: str, submission_id: str, payload_hash: str = "hash-1"):
    return await service.prepare_turn(
        workspace_id="ws1",
        chat_id="chat1",
        prompt=prompt,
        mode="append",
        parent_message_id=None,
        submission_id=submission_id,
        submission_payload_hash=payload_hash,
    )


@pytest.mark.asyncio
async def test_a_submission_is_found_in_an_earlier_segment(persistence_context):  # noqa: F811
    service, _lifecycle, message_store, _meta, _user = persistence_context
    committed = await _commit(service, "first", SUBMISSION)
    for index in range(50):
        await _commit(service, f"later {index} " + "x" * 2000, f"sub_{index:024d}")
    await message_store.rotate_segment(
        workspace_id="ws1", chat_id="chat1", summary="Earlier work", tokens_summarized=10
    )
    await _commit(service, "after compaction", "sub_" + "b2" * 12)

    found = await message_store.find_submission(
        workspace_id="ws1", chat_id="chat1", submission_id=SUBMISSION
    )
    assert found == (committed.user_message_id, "hash-1")
    assert await message_store.find_submission(
        workspace_id="ws1", chat_id="chat1", submission_id="sub_" + "c3" * 12
    ) is None


@pytest.mark.asyncio
async def test_only_lines_naming_the_submission_are_decoded(persistence_context, monkeypatch):  # noqa: F811
    service, _lifecycle, message_store, _meta, _user = persistence_context
    for index in range(40):
        await _commit(service, f"turn {index}", f"sub_{index:024d}")
    await _commit(service, "the one", SUBMISSION)
    decoded: list[bytes] = []
    loads = jsonl.orjson.loads

    def counting(data):
        decoded.append(bytes(data))
        return loads(data)

    monkeypatch.setattr(jsonl.orjson, "loads", counting)
    assert await message_store.find_submission(
        workspace_id="ws1", chat_id="chat1", submission_id=SUBMISSION
    ) is not None
    assert len(decoded) == 1
    assert SUBMISSION.encode() in decoded[0]


@pytest.mark.asyncio
async def test_conflicting_records_for_one_submission_are_still_refused(persistence_context, tmp_path):  # noqa: F811
    service, _lifecycle, message_store, _meta, _user = persistence_context
    committed = await _commit(service, "first", SUBMISSION, payload_hash="hash-1")
    jsonl.append_jsonl_dicts(
        chat_submission_ledger_path(tmp_path, "ws1", "chat1"),
        [{
            "kind": "submission", "submission_id": SUBMISSION,
            "user_message_id": committed.user_message_id, "submission_payload_hash": "hash-2",
        }],
    )
    with pytest.raises(RuntimeError, match="Conflicting durable records"):
        await message_store.find_submission(
            workspace_id="ws1", chat_id="chat1", submission_id=SUBMISSION
        )


@pytest.mark.asyncio
async def test_an_unusual_submission_id_falls_back_to_a_full_read(persistence_context, monkeypatch):  # noqa: F811
    _service, _lifecycle, message_store, _meta, _user = persistence_context
    searched: list[bytes] = []
    monkeypatch.setattr(
        message_store_lines_module,
        "read_jsonl_dicts_containing",
        lambda file, needle: searched.append(needle) or [],
    )
    await message_store.find_submission(
        workspace_id="ws1", chat_id="chat1", submission_id='sub_"quoted"'
    )
    assert searched == []


def test_the_byte_search_reads_lines_as_a_full_read_does(tmp_path: Path):
    file = tmp_path / "segment.jsonl"
    file.write_bytes(
        b'{"id": 1, "note": "needle"}\n'
        b'{"id": 2, "note": "hay"}\n'
        b'not json but has needle\n'
        b'["needle", "not a dict"]\n'
        b'{"id": 3, "note": "needle twice: needle"}\n'
        b'{"id": 4, "note": "needle at the end without a newline"}'
    )
    assert [row["id"] for row in read_jsonl_dicts_containing(file, b"needle")] == [1, 3, 4]
    file.write_bytes(b'{"id": 5, "note": "needle"}\n{"id": 6, "note": "needle, cut off')
    assert [row["id"] for row in read_jsonl_dicts_containing(file, b"needle")] == [5]
    empty = tmp_path / "empty.jsonl"
    empty.write_bytes(b"")
    assert read_jsonl_dicts_containing(empty, b"needle") == []
    assert read_jsonl_dicts_containing(tmp_path / "missing.jsonl", b"needle") == []
