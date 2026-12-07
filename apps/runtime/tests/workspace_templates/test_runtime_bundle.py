from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from local_runtime.runtime_bundle import (
    get_runtime_bundle_item,
    read_runtime_bundle_item_files,
)
from runtime_bundle_build import find_sdk_package_root, prepare_runtime_bundle


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def test_root_manifest_selects_general_and_default_skills() -> None:
    data_root = _repo_root() / "packages" / "runtime-bundle"
    manifest = json.loads((data_root / "runtime-bundle.json").read_text(encoding="utf-8"))
    schema = json.loads((data_root / "runtime-bundle.schema.json").read_text(encoding="utf-8"))

    items = [(item["kind"], item["id"]) for item in manifest["items"]]
    # General is the one bundled template; skills are pinned in tests/runtime.
    assert [entry for entry in items if entry[0] == "workspace_template"] == [
        ("workspace_template", "general")
    ]
    assert ("skill", "find-skills") in items
    declared_kinds = {
        definition["properties"]["kind"]["const"]
        for definition in schema["properties"]["items"]["items"]["oneOf"]
        for definition in [schema["$defs"][definition["$ref"].rsplit("/", 1)[-1]]]
    }
    assert declared_kinds == {"skill", "workspace_template"}


def test_runtime_build_finds_repo_sdk_package() -> None:
    runtime_root = _repo_root() / "apps" / "runtime"

    assert find_sdk_package_root(runtime_root) == _repo_root() / "packages" / "sdk" / "psh_sdk"


def test_prepared_runtime_bundle_hashes_general_payload() -> None:
    prepared = prepare_runtime_bundle(_repo_root() / "packages" / "runtime-bundle")

    manifest = json.loads(
        (_repo_root() / "packages" / "runtime-bundle" / "runtime-bundle.json").read_text(encoding="utf-8")
    )
    assert len(prepared.manifest["items"]) == len(manifest["items"])
    item = next(item for item in prepared.manifest["items"] if item["kind"] == "workspace_template")
    assert item["kind"] == "workspace_template"
    assert item["id"] == "general"
    assert item["path"] == "workspace_templates/general/payload"
    assert {entry["path"] for entry in item["files"]} == {
        "Agents.md",
        "mcp.json",
        "skills.json",
    }
    by_destination = {entry.destination: entry.source for entry in prepared.files}
    for entry in item["files"]:
        destination = f"{item['path']}/{entry['path']}"
        assert (
            hashlib.sha256(by_destination[destination].read_bytes()).hexdigest()
            == (entry["sha256"])
        )


def test_runtime_bundle_reader_uses_canonical_root_payload_in_source_checkout() -> None:
    item = get_runtime_bundle_item("workspace_template", "general")

    assert item is not None
    actual = {
        relative.as_posix(): content for relative, content in read_runtime_bundle_item_files(item)
    }
    source_root = _repo_root() / "packages" / "runtime-bundle" / "workspace-templates" / "General"
    expected = {
        path.relative_to(source_root).as_posix(): path.read_bytes()
        for path in source_root.rglob("*")
        if path.is_file() and path.name != ".DS_Store"
    }
    assert actual == expected


def test_runtime_bundle_rejects_paths_outside_data(tmp_path: Path) -> None:
    data_root = tmp_path / "data"
    data_root.mkdir()
    (data_root / "runtime-bundle.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "items": [
                    {
                        "kind": "skill",
                        "id": "unsafe",
                        "version": "1.0.0",
                        "path": "../outside",
                        "metadata": {
                            "display_name": "Unsafe",
                            "description": "Must not escape data.",
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="Unsafe runtime bundle path"):
        prepare_runtime_bundle(data_root)


def test_runtime_bundle_can_select_a_root_skill_payload(tmp_path: Path) -> None:
    data_root = tmp_path / "data"
    skill_root = data_root / "skills" / "example"
    skill_root.mkdir(parents=True)
    (skill_root / "SKILL.md").write_text("# Example", encoding="utf-8")
    (data_root / "runtime-bundle.json").write_text(
        json.dumps(
            {
                "schema_version": 1,
                "items": [
                    {
                        "kind": "skill",
                        "id": "example",
                        "version": "1.0.0",
                        "path": "skills/example",
                        "metadata": {
                            "display_name": "Example",
                            "description": "An offline example skill.",
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    prepared = prepare_runtime_bundle(data_root)

    assert prepared.manifest["items"][0]["path"] == "skills/example/payload"
    assert prepared.files[0].destination == "skills/example/payload/SKILL.md"
