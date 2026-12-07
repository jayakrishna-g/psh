from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.skills import bundled as bundled_skills
from local_runtime.skills import http_router as skills_route
from local_runtime.workspace import capabilities as capabilities_module
from local_runtime.workspace.capabilities import CapabilityRegistry


class _NoopRegistry:
    async def get(self, _workspace_id: str):
        return None


class _NoopStore:
    async def get(self, _workspace_id: str):
        raise KeyError(_workspace_id)


def _write_skill(root: Path, folder: str, frontmatter: str) -> None:
    skill_dir = root / folder
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\n{frontmatter}\n---\nUse this skill.\n", encoding="utf-8"
    )


def test_bundled_skill_directories_resolve_selected_payloads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skill_root = tmp_path / "example"
    skill_root.mkdir()
    item = SimpleNamespace(id="example")
    monkeypatch.setattr(bundled_skills, "get_runtime_bundle_items", lambda kind: (item,))
    monkeypatch.setattr(
        bundled_skills,
        "get_runtime_bundle_item_directory",
        lambda kind, item_id: skill_root if (kind, item_id) == ("skill", "example") else None,
    )

    assert bundled_skills.bundled_skill_directories() == [skill_root]


def test_bundled_default_overrides_global_and_workspace_skills(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    user_data_dir = tmp_path / "user-data"
    bundled_root = tmp_path / "bundled-skills"
    _write_skill(bundled_root, "example", "name: example\ndescription: Bundled default")
    _write_skill(
        user_data_dir / "skills",
        "example",
        "name: example\ndescription: Global install",
    )
    _write_skill(
        workspace_root / ".psh" / "skills",
        "example",
        "name: example\ndescription: Workspace install",
    )
    monkeypatch.setattr(
        capabilities_module,
        "bundled_skill_directories",
        lambda: [bundled_root],
    )

    registry = CapabilityRegistry(workspace_root, user_data_dir=user_data_dir)
    registry.initialize()

    assert registry.skill_directories[-1] == bundled_root.resolve()
    assert registry.skills_toolset is not None
    assert registry.skills_toolset.skills["example"].description == "Bundled default"


def test_bundled_skill_path_has_default_scope(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skill_file = tmp_path / "bundled" / "SKILL.md"
    monkeypatch.setattr(skills_route, "is_bundled_skill_path", lambda path: path == skill_file)

    assert skills_route._scope_for_path(skill_file, workspace_root=None) == "default"


def test_global_skills_folder_is_global_outside_home(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    # A data dir outside $HOME (custom PSH_HOME): its skills folder is still global.
    data = tmp_path / "psh-home"
    skill_file = data / "skills" / "vtest-skill" / "SKILL.md"
    skill_file.parent.mkdir(parents=True)
    skill_file.write_text("---\nname: vtest-skill\n---\n")
    monkeypatch.setattr(skills_route, "data_dir", lambda: data)
    monkeypatch.setattr(skills_route.Path, "home", classmethod(lambda cls: tmp_path / "elsewhere"))

    assert skills_route._scope_for_path(skill_file.resolve(), workspace_root=None) == "global"
    assert skills_route._scope_for_path((tmp_path / "other" / "SKILL.md"), workspace_root=None) == "unknown"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "skill_name", ["find-skills", "init", "author-skill", "psh-report-issue", "skill-submit"]
)
async def test_bundled_skill_is_listed_without_install(
    skill_name: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    directories = bundled_skills.bundled_skill_directories()
    monkeypatch.setattr(skills_route, "_global_skill_dirs", lambda: directories)

    skills = await skills_route.list_skills(_NoopRegistry(), _NoopStore())

    by_name = {skill.name: skill for skill in skills}
    assert skill_name in by_name
    skill = by_name[skill_name]
    assert skill.scope == "default"
    assert skill.source_path == str(
        Path(__file__).resolve().parents[4] / "packages" / "runtime-bundle" / "skills" / skill_name
    )
    assert skill.description


@pytest.mark.parametrize("skill_name", ["init", "author-skill", "psh-report-issue"])
def test_workspace_discovers_bundled_skills_before_psh_config_exists(
    skill_name: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path / "home")
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    registry = CapabilityRegistry(workspace_root, user_data_dir=tmp_path / "user-data")

    registry.initialize()

    assert not (workspace_root / ".psh").exists()
    assert registry.skills_toolset is not None
    skill = registry.skills_toolset.get_skill(skill_name)
    assert skill.content
    assert skill.uri == str(
        Path(__file__).resolve().parents[4] / "packages" / "runtime-bundle" / "skills" / skill_name
    )


@pytest.mark.asyncio
async def test_skill_list_uses_bundled_payload_over_installed_duplicate(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    installed_root = tmp_path / "installed"
    bundled_root = tmp_path / "bundled"
    _write_skill(
        installed_root,
        "find-skills",
        "name: find-skills\ndescription: Installed duplicate",
    )
    _write_skill(
        bundled_root,
        "find-skills",
        "name: find-skills\ndescription: Bundled default",
    )
    monkeypatch.setattr(
        skills_route,
        "_global_skill_dirs",
        lambda: [installed_root, bundled_root],
    )
    monkeypatch.setattr(
        skills_route,
        "is_bundled_skill_path",
        lambda path: bundled_root.resolve() in path.parents,
    )

    skills = await skills_route.list_skills(_NoopRegistry(), _NoopStore())

    assert len(skills) == 1
    assert skills[0].name == "find-skills"
    assert skills[0].description == "Bundled default"
    assert skills[0].source_path == str((bundled_root / "find-skills").resolve())
    assert skills[0].scope == "default"


@pytest.mark.asyncio
async def test_list_skills_recovers_unescaped_quote_scalars(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skills_root = tmp_path / "skills"
    _write_skill(
        skills_root,
        "vla-attention-viz",
        'name: vla-attention-viz\ndescription: "解释模型"看哪里"、注意力"',
    )
    _write_skill(
        skills_root,
        "quote-single",
        "name: quote-single\ndescription: 'it doesn't break'",
    )

    monkeypatch.setattr(skills_route, "_global_skill_dirs", lambda: [skills_root])

    skills = await skills_route.list_skills(_NoopRegistry(), _NoopStore())

    descriptions = {skill.name: skill.description for skill in skills}
    assert descriptions["vla-attention-viz"] == '解释模型"看哪里"、注意力'
    assert descriptions["quote-single"] == "it doesn't break"


@pytest.mark.asyncio
async def test_list_skills_skips_unrecoverable_skill(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    skills_root = tmp_path / "skills"
    _write_skill(skills_root, "good", "name: good\ndescription: Loads normally")
    _write_skill(skills_root, "bad", "name: [unterminated\ndescription: Broken")

    monkeypatch.setattr(skills_route, "_global_skill_dirs", lambda: [skills_root])

    skills = await skills_route.list_skills(_NoopRegistry(), _NoopStore())

    assert [skill.name for skill in skills] == ["good"]


def test_workspace_capabilities_use_tolerant_skill_loader(tmp_path: Path) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    data_root = tmp_path / "data"
    _write_skill(
        data_root / "skills",
        "vla-attention-viz",
        'name: vla-attention-viz\ndescription: "解释模型"看哪里"、注意力"',
    )

    registry = CapabilityRegistry(workspace_root, user_data_dir=data_root)
    registry.initialize()

    assert registry.skills_toolset is not None
    assert "vla-attention-viz" in registry.skills_toolset.skills
