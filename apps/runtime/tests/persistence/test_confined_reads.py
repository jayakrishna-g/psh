"""Checked descriptors preserve parsing and reject link/handle substitutions."""

from __future__ import annotations

import os
from pathlib import Path, PureWindowsPath

import pytest
from local_runtime.persistence.files.confined_read import ConfinedFile, UnsafeReadError
from local_runtime.persistence.files.jsonl import read_jsonl_dicts


@pytest.fixture
def files(tmp_path):
    owned = tmp_path / "owned" / "segment-000.jsonl"
    foreign = tmp_path / "foreign" / owned.name
    for path, content in ((owned, b'{"text":"owned"}\n'), (foreign, b'{"text":"FOREIGN"}\n')):
        path.parent.mkdir()
        path.write_bytes(content)
    return ConfinedFile(tmp_path, owned.relative_to(tmp_path)), owned, foreign


def link_or_skip(path, target):
    try:
        path.symlink_to(target, target_is_directory=target.is_dir())
    except OSError as error:
        if os.name == "nt" and error.winerror == 1314:
            pytest.skip("Creating symlinks requires Windows Developer Mode or privilege")
        raise


@pytest.mark.parametrize("content,expected", [
    (b'{"text":"owned"}\n', [{"text": "owned"}]),
    (b'\nnot-json\n[]\n{"text":"owned"}\n{"partial":', [{"text": "owned"}]),
    (None, []),
])
def test_confined_jsonl_preserves_tolerant_and_missing_file_reads(files, content, expected):
    source, owned, _ = files
    if content is None:
        owned.unlink()
    else:
        owned.write_bytes(content)
    assert read_jsonl_dicts(source) == expected


@pytest.mark.parametrize("ancestor", [False, True], ids=["segment-link", "chat-directory-link"])
def test_confined_reader_refuses_foreign_leaf_or_ancestor_link(files, ancestor):
    source, owned, foreign = files
    if ancestor:
        owned.parent.rename(owned.parent.with_name("saved"))
        link_or_skip(owned.parent, foreign.parent)
    else:
        owned.unlink()
        link_or_skip(owned, foreign)
    with pytest.raises(UnsafeReadError):
        read_jsonl_dicts(source)


def test_actual_opened_descriptor_is_checked_and_closed_on_refusal(files, monkeypatch):
    source, owned, foreign = files
    real_open = os.open
    descriptors = []

    def substituted(path, flags, *args, **kwargs):
        # Substitute only the final open; all pathname checks see the owned
        # file. This must be rejected based on the descriptor actually read.
        if Path(path) in {owned, Path(owned.name)}:
            descriptor = real_open(foreign, flags)
        else:
            descriptor = real_open(path, flags, *args, **kwargs)
        descriptors.append(descriptor)
        return descriptor

    monkeypatch.setattr(os, "open", substituted)
    with pytest.raises(UnsafeReadError):
        read_jsonl_dicts(source)
    for descriptor in descriptors:
        with pytest.raises(OSError):
            os.fstat(descriptor)


def test_ancestor_swap_during_leaf_open_cannot_redirect_the_read(files, monkeypatch):
    source, owned, foreign = files
    real_open = os.open
    opened = []

    def swapped(path, flags, *args, **kwargs):
        if Path(path) not in {owned, Path(owned.name)}:
            return real_open(path, flags, *args, **kwargs)
        saved = owned.parent.with_name("saved")
        owned.parent.rename(saved)
        try:
            link_or_skip(owned.parent, foreign.parent)
            opened.append(path)
            return real_open(path, flags, *args, **kwargs)
        finally:
            owned.parent.unlink(missing_ok=True)
            saved.rename(owned.parent)

    monkeypatch.setattr(os, "open", swapped)
    if os.name == "nt":
        # A full-path Windows open sees the foreign file; handle validation
        # must still detect it after the original directory is restored.
        with pytest.raises(UnsafeReadError):
            read_jsonl_dicts(source)
    else:
        # The pinned directory descriptor still addresses the owned file.
        assert read_jsonl_dicts(source) == [{"text": "owned"}]
    assert opened
    assert not owned.parent.is_symlink()


@pytest.mark.parametrize("relative", [
    Path("../foreign/segment-000.jsonl"), Path("/foreign/segment-000.jsonl"),
    PureWindowsPath(r"\foreign\segment-000.jsonl"), PureWindowsPath(r"C:foreign\segment-000.jsonl"),
])
def test_confined_source_rejects_paths_outside_root(tmp_path, relative):
    with pytest.raises(UnsafeReadError):
        ConfinedFile(tmp_path, relative)


def test_confined_reader_rejects_directory_in_place_of_segment(files):
    source, owned, _ = files
    owned.unlink()
    owned.mkdir()
    with pytest.raises(UnsafeReadError):
        read_jsonl_dicts(source)


@pytest.mark.parametrize("relative", [r"\foreign\segment-000.jsonl", r"C:\foreign\segment-000.jsonl", r"..\segment-000.jsonl"])
def test_a_posix_path_with_backslashes_cannot_escape_the_root_on_windows(tmp_path, monkeypatch, relative):
    """On Windows a PurePosixPath's backslashes become separators once joined
    to the root, so confinement is checked in the host's path flavor."""
    from pathlib import PurePosixPath, PureWindowsPath

    from local_runtime.persistence.files import confined_read

    monkeypatch.setattr(confined_read, "PurePath", PureWindowsPath)
    with pytest.raises(confined_read.UnsafeReadError, match="beneath the storage root"):
        confined_read.ConfinedFile(tmp_path, PurePosixPath(relative))


def test_a_relative_path_is_kept_in_the_host_flavor(tmp_path, monkeypatch):
    from pathlib import PurePosixPath, PureWindowsPath

    from local_runtime.persistence.files import confined_read

    monkeypatch.setattr(confined_read, "PurePath", PureWindowsPath)
    source = confined_read.ConfinedFile(tmp_path, PurePosixPath("workspace/chat/segment-000.jsonl"))
    assert source.relative == PureWindowsPath("workspace", "chat", "segment-000.jsonl")
    assert source.name == "segment-000.jsonl"
