from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from local_runtime.runtime_bundle import (
    get_runtime_bundle_item_directory,
    get_runtime_bundle_items,
)
from runtime_bundle_build import find_sdk_package_root, prepare_runtime_bundle


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def _write_manifest(data_root: Path, items: list[dict[str, object]]) -> None:
    data_root.mkdir(parents=True, exist_ok=True)
    (data_root / "runtime-bundle.json").write_text(
        json.dumps({"schema_version": 1, "items": items}),
        encoding="utf-8",
    )


# artifact-base first: the shared rules the other four require (`metadata.requires.skills`).
ARTIFACT_SKILLS = [
    "artifact-base",
    "artifact-reports",
    "artifact-slides",
    "artifact-posters",
    "artifact-dashboards",
]


def test_root_manifest_selects_bundled_skills_and_general_template() -> None:
    data_root = _repo_root() / "packages" / "runtime-bundle"
    manifest = json.loads((data_root / "runtime-bundle.json").read_text(encoding="utf-8"))
    schema = json.loads((data_root / "runtime-bundle.schema.json").read_text(encoding="utf-8"))

    assert [(item["kind"], item["id"]) for item in manifest["items"]] == [
        ("skill", "find-skills"),
        ("skill", "init"),
        ("skill", "author-skill"),
        ("skill", "psh-report-issue"),
        ("skill", "skill-submit"),
        *(("skill", skill_id) for skill_id in ARTIFACT_SKILLS),
        ("workspace_template", "general"),
    ]
    declared_kinds = {
        definition["properties"]["kind"]["const"]
        for reference in schema["properties"]["items"]["items"]["oneOf"]
        for definition in [schema["$defs"][reference["$ref"].rsplit("/", 1)[-1]]]
    }
    assert declared_kinds == {"skill", "workspace_template"}
    assert [item.id for item in get_runtime_bundle_items("skill")] == [
        "find-skills",
        "init",
        "author-skill",
        "psh-report-issue",
        "skill-submit",
        *ARTIFACT_SKILLS,
    ]


def test_prepared_runtime_bundle_hashes_find_skills_payload() -> None:
    prepared = prepare_runtime_bundle(_repo_root() / "packages" / "runtime-bundle")

    assert len(prepared.manifest["items"]) == 6 + len(ARTIFACT_SKILLS)
    item = next(item for item in prepared.manifest["items"] if item["id"] == "find-skills")
    assert item["kind"] == "skill"
    assert item["id"] == "find-skills"
    assert item["path"] == "skills/find-skills/payload"
    # The packaged runtime ships the Marketplace scripts with the skill.
    assert {entry["path"] for entry in item["files"]} == {"SKILL.md", "scripts/search.py", "scripts/install.py"}
    by_destination = {entry.destination: entry.source for entry in prepared.files}
    for entry in item["files"]:
        destination = f"{item['path']}/{entry['path']}"
        assert (
            hashlib.sha256(by_destination[destination].read_bytes()).hexdigest() == entry["sha256"]
        )


@pytest.mark.parametrize("skill_name", ["init", "author-skill"])
def test_prepared_bundle_includes_authoring_skill_and_its_resources(skill_name: str) -> None:
    prepared = prepare_runtime_bundle(_repo_root() / "packages" / "runtime-bundle")
    item = next(item for item in prepared.manifest["items"] if item["id"] == skill_name)
    files = {entry.destination: entry.source.read_bytes() for entry in prepared.files}

    assert item["kind"] == "skill"
    assert item["path"] == f"skills/{skill_name}/payload"
    assert any(entry["path"] == "SKILL.md" for entry in item["files"])
    assert any(entry["path"].startswith("references/") for entry in item["files"])
    for entry in item["files"]:
        packaged_content = files[f"{item['path']}/{entry['path']}"]
        assert hashlib.sha256(packaged_content).hexdigest() == entry["sha256"]


@pytest.mark.skipif(
    not (_repo_root() / "packages" / "runtime-bundle" / "skills" / "data.json").is_file(),
    reason="needs the marketplace skills catalog (packages/runtime-bundle/skills/data.json), which ships with the hosted services",
)
def test_bundled_find_skills_matches_catalog_and_uses_marketplace_tools() -> None:
    data_root = _repo_root() / "packages" / "runtime-bundle"
    manifest = json.loads((data_root / "runtime-bundle.json").read_text(encoding="utf-8"))
    catalog = json.loads((data_root / "skills" / "data.json").read_text(encoding="utf-8"))
    bundled = next(item for item in manifest["items"] if item["id"] == "find-skills")
    published = catalog["skills"][0]
    directory = get_runtime_bundle_item_directory("skill", "find-skills")

    assert directory == data_root / "skills" / "find-skills"
    assert published["skill_id"] == bundled["id"]
    assert published["version"] == bundled["version"]
    assert published["display_name"] == bundled["metadata"]["display_name"]
    assert published["description"] == bundled["metadata"]["description"]
    # Bundled with every runtime; the Store doesn't offer it separately.
    assert published["listed_in_marketplace"] is False
    skill_md = (directory / "SKILL.md").read_text(encoding="utf-8")
    # Search and install are this skill's own scripts, run via run_skill_script.
    assert 'script_name: "scripts/search.py"' in skill_md and 'script_name: "scripts/install.py"' in skill_md
    assert (directory / "scripts" / "search.py").is_file() and (directory / "scripts" / "install.py").is_file()
    # The agent must not be sent to unreviewed installers.
    assert "npx skills" in skill_md and "Never install skills any other way" in skill_md


def test_prepared_bundle_includes_report_helper_with_matching_hashes() -> None:
    prepared = prepare_runtime_bundle(_repo_root() / "packages" / "runtime-bundle")
    items = {item["id"]: item for item in prepared.manifest["items"]}
    assert "psh-report-issue" in items
    item = items["psh-report-issue"]
    assert item["kind"] == "skill"
    assert item["path"] == "skills/psh-report-issue/payload"
    assert {entry["path"] for entry in item["files"]} == {
        "SKILL.md",
        "scripts/report_issue.py",
    }
    by_destination = {entry.destination: entry.source for entry in prepared.files}
    for entry in item["files"]:
        content = by_destination[f"{item['path']}/{entry['path']}"].read_bytes()
        assert hashlib.sha256(content).hexdigest() == entry["sha256"]


def test_runtime_build_finds_repo_sdk_package() -> None:
    runtime_root = _repo_root() / "apps" / "runtime"

    assert find_sdk_package_root(runtime_root) == _repo_root() / "packages" / "sdk" / "psh_sdk"


def test_runtime_bundle_can_select_a_root_skill_payload(tmp_path: Path) -> None:
    data_root = tmp_path / "data"
    skill_root = data_root / "skills" / "example"
    skill_root.mkdir(parents=True)
    (skill_root / "SKILL.md").write_text("# Example", encoding="utf-8")
    _write_manifest(
        data_root,
        [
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
    )

    prepared = prepare_runtime_bundle(data_root)

    assert prepared.manifest["items"][0]["path"] == "skills/example/payload"
    assert prepared.files[0].destination == "skills/example/payload/SKILL.md"


def test_runtime_bundle_skips_python_bytecode_caches(tmp_path: Path) -> None:
    """Stray ``__pycache__`` artifacts must never ship in the bundle.

    Running a bundled skill's scripts in place (tests, dev stack) compiles
    them, and the packer used to include those ``.pyc`` files — which made
    the bundle hash test fail on a dirty checkout.
    """
    data_root = tmp_path / "data"
    skill_root = data_root / "skills" / "example"
    scripts = skill_root / "scripts"
    scripts.mkdir(parents=True)
    (skill_root / "SKILL.md").write_text("# Example", encoding="utf-8")
    (scripts / "helper.py").write_text("print('hi')\n", encoding="utf-8")
    cache = scripts / "__pycache__"
    cache.mkdir()
    (cache / "helper.cpython-312.pyc").write_bytes(b"\x00bytecode")
    _write_manifest(
        data_root,
        [
            {
                "kind": "skill",
                "id": "example",
                "version": "1.0.0",
                "path": "skills/example",
                "metadata": {
                    "display_name": "Example",
                    "description": "An example skill with a dirty cache directory.",
                },
            }
        ],
    )

    prepared = prepare_runtime_bundle(data_root)

    packaged = {entry["path"] for entry in prepared.manifest["items"][0]["files"]}
    assert packaged == {"SKILL.md", "scripts/helper.py"}
    assert all("__pycache__" not in file.destination for file in prepared.files)


def test_runtime_bundle_rejects_skill_without_root_skill_md(tmp_path: Path) -> None:
    data_root = tmp_path / "data"
    nested_root = data_root / "skills" / "example" / "nested"
    nested_root.mkdir(parents=True)
    (nested_root / "SKILL.md").write_text("# Nested", encoding="utf-8")
    _write_manifest(
        data_root,
        [
            {
                "kind": "skill",
                "id": "example",
                "version": "1.0.0",
                "path": "skills/example",
                "metadata": {
                    "display_name": "Example",
                    "description": "An invalid nested skill.",
                },
            }
        ],
    )

    with pytest.raises(ValueError, match="needs a root SKILL.md"):
        prepare_runtime_bundle(data_root)


def test_runtime_bundle_rejects_paths_outside_data(tmp_path: Path) -> None:
    data_root = tmp_path / "data"
    _write_manifest(
        data_root,
        [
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
    )

    with pytest.raises(ValueError, match="Unsafe runtime bundle path"):
        prepare_runtime_bundle(data_root)


def test_artifact_skills_are_bundled_first_party_skills() -> None:
    """Each artifact skill ships in the runtime bundle with a SKILL.md named after it and the references it links."""
    import re

    data_root = _repo_root() / "packages" / "runtime-bundle"
    manifest = json.loads((data_root / "runtime-bundle.json").read_text(encoding="utf-8"))
    by_id = {item["id"]: item for item in manifest["items"] if item["kind"] == "skill"}
    prepared = {item["id"]: item for item in prepare_runtime_bundle(data_root).manifest["items"]}

    for skill_id in ARTIFACT_SKILLS:
        directory = get_runtime_bundle_item_directory("skill", skill_id)
        assert directory == data_root / "skills" / skill_id
        front = (directory / "SKILL.md").read_text(encoding="utf-8").split("---")[1]
        assert re.search(rf"^name: {skill_id}$", front, re.M)
        assert re.search(r"^description: .{40,}$", front, re.M)
        assert by_id[skill_id]["path"] == f"skills/{skill_id}"
        # Every reference the skill links ships with it, and nothing it never links.
        body = (directory / "SKILL.md").read_text(encoding="utf-8")
        linked = set(re.findall(r"\]\((references/[\w.-]+\.md)\)", body))
        assert {entry["path"] for entry in prepared[skill_id]["files"]} == {"SKILL.md", *linked}
        if skill_id != "artifact-base":
            assert re.search(r'^    skills: \["artifact-base"\]$', front, re.M), skill_id
