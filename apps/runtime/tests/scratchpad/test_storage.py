from __future__ import annotations

from pathlib import Path

import pytest
from local_runtime.scratchpad.storage import (
    StorageSnapshotError,
    ensure_storage_directory,
    require_regular_storage_file,
    snapshot_regular_file,
)


def _create_symlink(link: Path, target: Path, *, target_is_directory: bool = False) -> None:
    try:
        link.symlink_to(target, target_is_directory=target_is_directory)
    except OSError as exc:
        pytest.skip(f"symlink creation is unavailable on this platform: {exc}")


def test_storage_directory_rejects_symlink(tmp_path: Path) -> None:
    target = tmp_path / "target"
    target.mkdir()
    link = tmp_path / "scratchpad"
    _create_symlink(link, target, target_is_directory=True)

    with pytest.raises(OSError, match="not a real directory"):
        ensure_storage_directory(link)


def test_storage_file_rejects_symlink(tmp_path: Path) -> None:
    target = tmp_path / "target.json"
    target.write_text("{}", encoding="utf-8")
    link = tmp_path / "manifest.json"
    _create_symlink(link, target)

    with pytest.raises(OSError, match="not a real regular file"):
        require_regular_storage_file(link)


def test_snapshot_regular_file_is_portable_and_bounded(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    source = root / "result.bin"
    source.write_bytes(b"result")

    snapshot = snapshot_regular_file(root, Path("result.bin"), max_bytes=6, chunk_bytes=2)
    try:
        assert snapshot.path.read_bytes() == b"result"
        assert snapshot.size_bytes == 6
        assert snapshot.sha256 == "f6a214f7a5fcda0c2cee9660b7fc29f5649e3c68aad48e20e950137c98913a68"
    finally:
        snapshot.path.unlink(missing_ok=True)

    with pytest.raises(StorageSnapshotError) as exc:
        snapshot_regular_file(root, Path("result.bin"), max_bytes=5)
    assert exc.value.reason == "too_large"


def test_snapshot_regular_file_rejects_linked_components(tmp_path: Path) -> None:
    root = tmp_path / "root"
    outside = tmp_path / "outside"
    root.mkdir()
    outside.mkdir()
    (outside / "secret.txt").write_text("secret", encoding="utf-8")
    linked = root / "linked"
    _create_symlink(linked, outside, target_is_directory=True)

    with pytest.raises(StorageSnapshotError) as exc:
        snapshot_regular_file(root, Path("linked/secret.txt"), max_bytes=1024)
    assert exc.value.reason == "link"
