from __future__ import annotations

import errno
import os

import pytest
from local_runtime.persistence.files import jsonl
from local_runtime.persistence.files.jsonl import (
    append_jsonl_dicts,
    read_jsonl_dicts,
    replace_jsonl_dicts,
)


def test_jsonl_helpers_append_replace_and_skip_invalid(tmp_path):
    path = tmp_path / "events.jsonl"

    append_jsonl_dicts(path, [{"a": 1}, {"b": "two"}])

    assert path.read_bytes() == b'{"a":1}\n{"b":"two"}\n'
    assert read_jsonl_dicts(path) == [{"a": 1}, {"b": "two"}]

    path.write_bytes(path.read_bytes() + b'{"partial"')

    assert read_jsonl_dicts(path) == [{"a": 1}, {"b": "two"}]

    replace_jsonl_dicts(path, [{"c": 3}])

    assert path.read_bytes() == b'{"c":3}\n'
    assert read_jsonl_dicts(path) == [{"c": 3}]


@pytest.mark.parametrize(
    "tail", [b'{"partial":', b'{"text":"\xe4\xbd', b'{"complete":true}', b"broken\n"]
)
def test_append_after_interruption_preserves_bytes_and_next_complete_record(tmp_path, tail):
    path = tmp_path / "events.jsonl"
    original = b'{"earlier":1}\n' + tail
    path.write_bytes(original)

    append_jsonl_dicts(path, [{"next": 2}])

    if tail in (b'{"partial":', b'{"text":"\xe4\xbd'):
        backups = list(tmp_path.glob("*.torn"))
        assert len(backups) == 1
        assert backups[0].read_bytes() == tail
        assert path.read_bytes() == b'{"earlier":1}\n{"next":2}\n'
    else:
        assert path.read_bytes().startswith(original)
    expected = [{"earlier": 1}]
    if tail == b'{"complete":true}':
        expected.append({"complete": True})
    assert read_jsonl_dicts(path) == [*expected, {"next": 2}]


def test_serialization_failure_does_not_partially_append_a_batch(tmp_path):
    path = tmp_path / "events.jsonl"
    path.write_bytes(b'{"earlier":1}\n')

    with pytest.raises(TypeError):
        append_jsonl_dicts(path, [{"first": 2}, {"bad": object()}])

    assert path.read_bytes() == b'{"earlier":1}\n'


def test_every_byte_cut_of_a_unicode_record_allows_the_next_append(tmp_path):
    path = tmp_path / "events.jsonl"
    encoded = '{"id":"interrupted","text":"hello 世界 👋\\nnext line"}\n'.encode()
    prefix = b'{"id":"earlier"}\n'
    for cut in range(len(encoded) + 1):
        before = prefix + encoded[:cut]
        path.write_bytes(before)
        append_jsonl_dicts(path, [{"id": "next"}])
        if 0 < cut < len(encoded) - 1:
            assert any(p.read_bytes() == encoded[:cut] for p in tmp_path.glob("*.torn")), cut
        else:
            assert path.read_bytes().startswith(before), cut
        records = read_jsonl_dicts(path)
        assert records[0] == {"id": "earlier"}, cut
        assert records[-1] == {"id": "next"}, cut
        assert len(records) == (3 if cut >= len(encoded) - 1 else 2), cut


def test_quarantine_failure_leaves_torn_source_unchanged(tmp_path, monkeypatch):
    path = tmp_path / "events.jsonl"
    original = b'{"earlier":1}\n{"torn":'
    path.write_bytes(original)

    def fail_sync(_fd):
        raise OSError(errno.ENOSPC, "injected disk full")

    monkeypatch.setattr(os, "fsync", fail_sync)
    with pytest.raises(OSError, match="injected disk full"):
        append_jsonl_dicts(path, [{"next": 2}])
    assert path.read_bytes() == original


def test_retry_after_quarantine_does_not_duplicate_the_same_torn_fragment(tmp_path, monkeypatch):
    path = tmp_path / "events.jsonl"
    original = b'{"earlier":1}\n{"torn":'
    path.write_bytes(original)

    def fail_directory_sync(_path):
        raise OSError("injected interruption after quarantine")

    with monkeypatch.context() as patch:
        patch.setattr(jsonl, "sync_directory", fail_directory_sync)
        with pytest.raises(OSError, match="injected"):
            append_jsonl_dicts(path, [{"next": 2}])
    assert path.read_bytes() == original
    append_jsonl_dicts(path, [{"next": 2}])
    backups = list(tmp_path.glob("*.torn"))
    assert len(backups) == 1
    assert backups[0].read_bytes() == b'{"torn":'
    assert read_jsonl_dicts(path) == [{"earlier": 1}, {"next": 2}]


def test_replace_failure_preserves_original_and_cleans_own_temporary_file(tmp_path, monkeypatch):
    path = tmp_path / "events.jsonl"
    original = b'{"earlier":1}\n'
    path.write_bytes(original)

    def fail_replace(*_args):
        raise OSError(errno.ENOSPC, "injected disk full")

    monkeypatch.setattr(jsonl, "atomic_replace", fail_replace)
    with pytest.raises(OSError, match="injected disk full"):
        replace_jsonl_dicts(path, [{"replacement": 2}])

    assert path.read_bytes() == original
    assert list(tmp_path.iterdir()) == [path]


def test_replace_is_durable_before_publication(tmp_path, monkeypatch):
    path = tmp_path / "events.jsonl"
    path.write_bytes(b'{"earlier":1}\n')
    calls = []
    real_sync = os.fsync
    real_replace = jsonl.atomic_replace

    def sync(fd):
        calls.append("sync")
        return real_sync(fd)

    def replace(source, target):
        assert calls, "replacement was published before its content was synced"
        calls.append("replace")
        return real_replace(source, target)

    monkeypatch.setattr(os, "fsync", sync)
    monkeypatch.setattr(jsonl, "atomic_replace", replace)
    replace_jsonl_dicts(path, [{"replacement": 2}])
    assert calls.index("sync") < calls.index("replace")
