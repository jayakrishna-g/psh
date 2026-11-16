"""What the launcher in front of a command says about the command.

``launchers`` holds the tables the walk steps over: which words are launchers,
which of their flags take a value, which spend a positional of their own, and
which of them move the command somewhere else or hand it code this walk cannot
read. Each of those answers changes a verdict, so each is pinned here.
"""

from __future__ import annotations

import pytest
from local_runtime.harness.auto_review.launchers import (
    _command_head,
    _interpreter_name,
    carries_unread_code,
    wrapper_directory,
)
from local_runtime.harness.auto_review.policy import (
    Tier,
    classify_action,
)
from local_runtime.harness.auto_review.shell_walk import _invocations, _tokens


# --------------------------------------------------------------------------
# A wrapper that changes the directory its command runs in
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("command", "directory"),
    [
        ("env -C /srv rm -rf x", "/srv"),
        ("env --chdir=/srv rm -rf x", "/srv"),
        ("env --chdir /srv rm -rf x", "/srv"),
        ("chroot /mnt rm -rf x", "/mnt"),
        ("proot -w /srv rm -rf x", "/srv"),
        ("proot -r /srv rm -rf x", "/srv"),
        ("sudo -D /srv rm -rf x", "/srv"),
        ("env FOO=1 -C /srv rm -rf x", "/srv"),
        ("npm test", None),
        ("env FOO=1 npm test", None),
        ("timeout 30 npm test", None),
        # `flock`'s positional is a lock file, not a directory to run in.
        ("flock /tmp/lock rm -rf x", None),
    ],
)
def test_the_directory_a_wrapper_names_is_read(command, directory):
    """Read from the wrapper prefix, so it belongs to that one invocation."""

    tokens = _tokens(command)
    head = _command_head(tokens)

    assert head is not None
    assert wrapper_directory(tokens, head) == directory


@pytest.mark.parametrize(
    "command",
    [
        "env -C /srv rm -rf x",
        "env --chdir=/srv rm -rf x",
        "chroot /mnt rm -rf x",
        "proot -w /srv rm -rf x",
        "env -C /srv rm -rf build",
    ],
)
def test_a_delete_under_a_wrapper_directory_is_not_in_the_project(command, boundary):
    """`cwd` was read from `cd` alone, and these never set it.

    `env -C /srv rm -rf x` deletes `/srv/x`. With no directory recorded, `x`
    resolved against the workspace, came back inside it, and the delete was
    graded as the project's own work -- including `rm -rf build`, where the
    name looks reassuring and the directory is somebody else's.
    """

    tier, findings = classify_action("execute", {"command": command}, boundary)

    assert tier is Tier.FLOOR, [f.detail for f in findings]


@pytest.mark.parametrize(
    "command",
    ["env -C build rm -rf x", "env -C . npm test", "env -C src touch y"],
)
def test_a_wrapper_directory_inside_the_project_is_still_ordinary(
    command, boundary_with_script
):
    """The directory is applied, not merely objected to."""

    (boundary_with_script.workspace_root / "src").mkdir(exist_ok=True)

    tier, findings = classify_action("execute", {"command": command}, boundary_with_script)

    assert tier is Tier.IN_PROJECT_WRITE, [f.detail for f in findings]


def test_a_wrapper_directory_does_not_carry_down_the_chain(boundary_with_script):
    """A `cd` changes the directory for what follows; `env -C` does not.

    `env -C /srv rm -rf x && rm -rf build` deletes `/srv/x` and then
    `build` inside the project, so the recorded directories have to differ
    between the two invocations.
    """

    command = "env -C /srv rm -rf x && rm -rf build"

    directories = [cwd for _args, cwd, _writes in _invocations(command)]

    assert directories == ["/srv", None]


# --------------------------------------------------------------------------
# Code the walk never read
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    "command",
    [
        "eval 'rm -rf /srv'",
        'eval "rm -rf /srv"',
        "eval $CMD",
        "fish -c 'rm -rf /srv'",
        "csh -c 'rm -rf /srv'",
        "tcsh -c 'rm -rf /srv'",
        "python3 -c 'import os; os.system(\"rm -rf /srv\")'",
        "python -c 'x'",
        "node -e 'require(\"fs\").rmSync(\"/srv\")'",
        "nodejs -p '1+1'",
        "perl -e 'system(\"rm -rf /srv\")'",
        "ruby -e 'x'",
        "php -r 'x'",
        # Once the walk steps over `watch`, the command word is a string.
        "watch 'rm -rf /etc'",
    ],
)
def test_code_the_walk_never_read_is_recognised(command):
    """A payload nothing descended is not evidence of anything.

    `sh -c 'rm -rf /srv'` is descended into and graded on what it runs. These
    are not, and the payload then sat in the operand list as a single token:
    `rm -rf /srv` holds a `/`, so it was placed against the workspace, found
    inside it, and the line came out as the project's own work.
    """

    assert carries_unread_code(_invocations(command))


@pytest.mark.parametrize(
    "command",
    [
        "npm test",
        "sh -c 'rm -rf /srv'",
        "bash -lc 'npm test'",
        "node build.js",
        "python3 -m pytest",
        "git commit -m 'add sudo support'",
        "awk '{print $1, $2}' src/a.txt",
        "eval",
    ],
)
def test_a_readable_command_is_not_mistaken_for_unread_code(command):
    """The guard must not swallow the ordinary case.

    A `sh -c` script *is* read, so it keeps being graded on what it runs
    rather than refused wholesale; `node build.js` and `python3 -m pytest` run
    a file and a module, not a string; and the argument of `-m` is data.
    """

    assert not carries_unread_code(_invocations(command))


@pytest.mark.parametrize(
    "command",
    [
        "eval 'rm -rf /srv'",
        "eval 'npm test'",
        "fish -c 'npm test'",
        "python3 -c 'print(1)'",
        "node -e '1'",
        "watch 'rm -rf /etc'",
    ],
)
def test_unread_code_is_never_the_projects_own_work(command, boundary_with_script):
    """Whatever it turns out to run, nothing here knows yet."""

    tier, _ = classify_action("execute", {"command": command}, boundary_with_script)

    assert tier in (Tier.FLOOR, Tier.REVIEWABLE)


# --------------------------------------------------------------------------
# The interpreter's installed name, and the code it is handed
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("token", "name"),
    [
        ("python3.11", "python"),
        ("python3", "python"),
        ("/usr/bin/python3.12", "python"),
        ("perl5.36", "perl"),
        ("ruby3.1", "ruby"),
        ("php8.2", "php"),
        ("PWSH.EXE", "pwsh"),
        ("node", "node"),
        ("deno", "deno"),
        # Digits that are the name, not a version: stripping them would leave
        # nothing, and an empty name matches an empty table key.
        ("7z", "7z"),
    ],
)
def test_an_interpreter_is_recognised_whatever_version_it_ships_as(token, name):
    """The table is keyed on the base name because the installed one has a version.

    Exact-basename lookup missed `python3.11`, `perl5.36`, `ruby3.1` and
    `php8.2` -- the spelling a real host actually has -- and their `-c`/`-e`
    payload then read as an ordinary in-project path.
    """

    assert _interpreter_name(token) == name


@pytest.mark.parametrize(
    "command",
    [
        "pwsh -c 'rm -rf /srv'",
        "pwsh -Command 'rm -rf /srv'",
        "powershell -c 'rm -rf /srv'",
        "python3.11 -c 'import os; os.system(\"rm -rf /srv\")'",
        "perl5.36 -e 'system(\"rm -rf /srv\")'",
        "ruby3.1 -e 'system(\"rm -rf /srv\")'",
        "php8.2 -r 'system(\"rm -rf /srv\");'",
        "deno eval 'Deno.removeSync(\"/srv\")'",
        "osascript -e 'do shell script \"rm -rf /srv\"'",
        "bun -e 'require(\"fs\").rmSync(\"/srv\")'",
        "lua -e 'os.execute(\"rm -rf /srv\")'",
    ],
)
def test_code_handed_to_an_interpreter_is_never_the_projects_own_work(command):
    """Every one of these was trusted: the payload is one token holding a `/`.

    So it placed against the workspace, resolved inside it, and the line came
    out as ordinary project work. `pwsh`, `deno` and `osascript` were never in
    the table; the versioned spellings were in it under a name no host uses.
    """

    assert carries_unread_code(_invocations(command))


@pytest.mark.parametrize(
    "command",
    [
        "$SHELL -c 'rm -rf /srv'",
        "${SHELL} -c 'rm -rf /srv'",
        "$BASH -c 'rm -rf /srv'",
        "$0 -c 'rm -rf /srv'",
        '"$SHELL" -c \'rm -rf /srv\'',
        "`which sh` -c 'rm -rf /srv'",
        # Even a harmless-looking payload: what `$SHELL` is cannot be read, so
        # neither can the meaning of the flags after it.
        "$SHELL -c 'npm test'",
    ],
)
def test_a_command_word_decided_at_run_time_is_unread_code(command):
    """`$SHELL -c 'rm -rf /srv'` was trusted, and nothing was wrong with the walk.

    The head is not a shell name, so the `-c` payload was never descended
    into, and it holds no whitespace, so the "head is a command string" check
    passed it too. A `$` or a backtick in the command word means the program is
    chosen at run time; nothing after it can be graded.
    """

    assert carries_unread_code(_invocations(command))


@pytest.mark.parametrize(
    "command",
    ["npm test", "./run.sh", "git status", "sh -c 'npm test'", "7z x archive.7z"],
)
def test_an_ordinary_command_word_is_not_unread_code(command):
    """The guard must not swallow the ordinary case it sits in front of."""

    assert not carries_unread_code(_invocations(command))
