"""Tests for skill route helpers."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi import HTTPException
from local_runtime.skills.http_router import _parse_repo_id, _resolve_dest


@pytest.mark.parametrize(
    "skill_name",
    [
        "../escape",
        "../../etc/passwd",
        "/absolute",
        "dir/name",
        "Skill",
        "-skill",
        "skill-",
        "skill--name",
        "a" * 65,
    ],
)
def test_parse_repo_id_rejects_invalid_skill_names(skill_name: str) -> None:
    with pytest.raises(HTTPException) as exc:
        _parse_repo_id(f"owner/repo@{skill_name}")

    assert exc.value.status_code == 422


@pytest.mark.parametrize(
    "repo_id,expected",
    [
        ("owner/repo@a", ("owner", "repo", "a")),
        ("owner/repo@skill-name-1", ("owner", "repo", "skill-name-1")),
    ],
)
def test_parse_repo_id_accepts_agentskills_names(
    repo_id: str,
    expected: tuple[str, str, str],
) -> None:
    assert _parse_repo_id(repo_id) == expected


@pytest.mark.parametrize("target", ["workspace", "global"])
def test_resolve_dest_rejects_paths_outside_skill_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    target: str,
) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()
    data_root = tmp_path / "data"
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(data_root))

    with pytest.raises(HTTPException) as exc:
        _resolve_dest(target, str(workspace_root), "../escape")

    assert exc.value.status_code == 422


def test_resolve_dest_keeps_valid_workspace_skill_under_skill_root(tmp_path: Path) -> None:
    workspace_root = tmp_path / "workspace"
    workspace_root.mkdir()

    dest = _resolve_dest("workspace", str(workspace_root), "skill-name")

    assert dest == (workspace_root / ".cairnly" / "skills" / "skill-name").resolve()


def test_resolve_dest_keeps_valid_global_skill_under_data_dir(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    data_root = tmp_path / "data"
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(data_root))

    dest = _resolve_dest("global", None, "skill-name")

    assert dest == (data_root / "skills" / "skill-name").resolve()
