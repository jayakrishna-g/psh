from __future__ import annotations

import pytest

from cairnly_sdk.skills import file_policy_problems, note_required_problems, policy_problems


def _codes(paths: list[str]) -> dict[str, str]:
    return {problem.path: problem.code for problem in file_policy_problems(paths)}


def test_allowed_files_and_scripts_under_scripts_pass() -> None:
    paths = ["SKILL.md", "LICENSE", "LICENSE.txt", "ref/data.json", "img/logo.PNG", "scripts/run.py", "scripts/a/b.sh"]
    assert file_policy_problems(paths) == []


@pytest.mark.parametrize(
    "path",
    [
        "bin/tool.exe", "lib/x.so", "a.PHP", "macro.XLSM", "dist/pkg.tar.gz", "pkg.TGZ", "id.pem", "config/prod.env", ".env",
        "data.tar", "x.gz", "y.tar.bz2", "z.tar.xz", "w.bz2", "v.xz", "u.zst", "scripts/setup.PS1", "m.psm1", "m.psd1",
        ".env.local", "conf/.ENV.production",
    ],
)
def test_banned_types_block_case_insensitively(path: str) -> None:
    assert _codes([path]) == {path: "banned_file_type"}
    assert len(policy_problems([path])) == 1


@pytest.mark.parametrize("name", [".env", ".zshrc", ".sudoers"])
def test_dotfiles_named_exactly_are_banned(name: str) -> None:
    assert _codes([name, f"nested/{name}"]) == {name: "banned_file_type", f"nested/{name}": "banned_file_type"}


def test_scripts_outside_top_level_scripts_folder_need_a_note() -> None:
    codes = _codes(["run.py", "tools/scripts/x.js", "src/q.SQL", "scripts/ok.ts"])
    assert codes == {"run.py": "script_outside_scripts", "tools/scripts/x.js": "script_outside_scripts", "src/q.SQL": "script_outside_scripts"}
    # Overridable with a note, not a hard block.
    assert policy_problems(["run.py"]) == []
    [problem] = note_required_problems(["run.py", "scripts/ok.py", "x.exe"])
    assert (problem.path, problem.message, problem.blocking, problem.needs_note) == (
        "run.py", "run.py: scripts must live in ./scripts/", False, True
    )


def test_unknown_types_are_flagged_but_not_blocking() -> None:
    problems = file_policy_problems(["Makefile", "notes.rst", "scripts/x.rb"])
    assert {p.code for p in problems} == {"unknown_file_type"}
    assert not any(p.blocking or p.needs_note for p in problems)
    assert policy_problems(["Makefile", "notes.rst"]) == []


@pytest.mark.parametrize("name", [".env.example", ".env.sample", ".env.template"])
def test_env_templates_are_not_banned(name: str) -> None:
    assert policy_problems([name]) == []


def test_a_skill_md_below_the_root_needs_a_note() -> None:
    codes = _codes(["SKILL.md", "scripts/SKILL.md", "ref/deep/skill.MD", "notes.md"])
    assert codes == {"scripts/SKILL.md": "nested_skill_md", "ref/deep/skill.MD": "nested_skill_md"}
    assert policy_problems(["SKILL.md", "scripts/SKILL.md"]) == []
    [problem] = note_required_problems(["SKILL.md", "scripts/SKILL.md"])
    assert (problem.message, problem.blocking, problem.needs_note) == (
        "scripts/SKILL.md: SKILL.md belongs only at the skill's root; this one is probably a misnamed file",
        False,
        True,
    )
