"""Customization behavior during the first authenticated scope migration."""

from __future__ import annotations

from local_runtime.persistence.scope_migration import _copy_customization_file


def test_invalid_bootstrap_customization_does_not_block_scope_migration(tmp_path) -> None:
    source = tmp_path / "source"
    target = tmp_path / "target"
    source.mkdir()
    (source / "customization.json").write_text("not-json", encoding="utf-8")

    copied = _copy_customization_file(source, target)

    assert copied == 0
    assert not (target / "customization.json").exists()


def test_existing_authenticated_customization_wins(tmp_path) -> None:
    source = tmp_path / "source"
    target = tmp_path / "target"
    source.mkdir()
    target.mkdir()
    (source / "customization.json").write_text(
        '{"tone":"friendly","custom_instructions":"bootstrap"}',
        encoding="utf-8",
    )
    target_file = target / "customization.json"
    target_file.write_text(
        '{"tone":"concise","custom_instructions":"authenticated"}',
        encoding="utf-8",
    )

    copied = _copy_customization_file(source, target)

    assert copied == 0
    assert '"authenticated"' in target_file.read_text(encoding="utf-8")
