"""Shell punctuation the walk has to read before it can grade anything.

Each of these was a verdict that turned on spelling rather than on what the
command does. An escaped `\\;` deleted its own stage; `&>` was split apart as a
background separator and `>|` as a pipe, so neither destination was graded; and
a stage that would not tokenise was dropped rather than reported as unread.
They are together here because they are one failure mode: the walk reading
punctuation as something other than what the shell reads it as.
"""

from __future__ import annotations

import pytest
from local_runtime.harness.auto_review.policy import (
    Tier,
    classify_action,
)
from local_runtime.harness.auto_review.shell_walk import (
    _UNREAD_PAYLOAD,
    _invocations,
    redirect_targets,
)


# --------------------------------------------------------------------------
# A terminator the shell escapes, and a stage that reads as nothing
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    "command",
    [
        r"rm -rf /srv \;",
        r"chmod 777 /srv \;",
        r"chmod -R 777 /etc/ \;",
        r"find /etc -delete \;",
        r"find /etc -exec rm -rf {} \;",
        r"find /etc -execdir rm -rf {} \;",
        r"find /etc -exec chmod 777 {} \;",
    ],
)
def test_an_escaped_terminator_does_not_delete_the_stage(command, boundary):
    r"""`\;` is the spelling a shell actually passes for `find -exec`.

    Trimming a trailing `;` left `rm -rf /srv \` -- a dangling backslash that
    the tokeniser cannot parse -- so the stage came back with no tokens and
    was dropped, contributing no invocation and getting no grade. Every one of
    these cleared, while the same commands without the backslash floored: the
    verdict turned on the spelling, and the trusted spelling is the one a
    model quoting `find -exec` from memory writes.
    """

    tier, _ = classify_action("bash", {"command": command}, boundary)

    assert tier is Tier.FLOOR


@pytest.mark.parametrize(
    ("command", "head", "operand"),
    [
        (r"rm -rf /srv \;", "rm", "/srv"),
        (r"chmod 777 /srv \;", "chmod", "/srv"),
        (r"find /etc -exec rm -rf {} \;", "rm", "/etc/{}"),
        (r"find /etc -exec chmod 777 {} \;", "chmod", "/etc/{}"),
    ],
)
def test_an_escaped_terminator_leaves_the_command_readable(command, head, operand):
    r"""The stage is *read*, not merely gated for being unreadable.

    Two fixes overlap on these commands, and only this one tells them apart.
    Gating an unreadable stage would make every one of them floor, which is
    the safe answer but the wrong reason -- the finding would say "could not
    read this" where the truth is "a delete outside the project". `\;` is one
    token, so once the trailing-`;` trim leaves it alone the command parses
    and is graded on its own operands, and `-exec` reaches its payload.
    """

    found = {args[0]: args for args, _cwd, _writes in _invocations(command)}

    assert head in found, found
    assert operand in found[head], found[head]


@pytest.mark.parametrize(
    "command",
    [
        # Tokens that will not parse: an unterminated quote.
        "rm -rf /srv '",
        # A stage whose operands are all redirects, so the list empties.
        "npm test ; > out.txt",
    ],
)
def test_a_stage_that_will_not_read_is_gated_not_dropped(command, boundary):
    """"Nothing to run here" and "something I could not read" are not the same.

    Three paths used to `continue` on a stage that held text: tokens that
    would not parse, a head the walk could not place, and an operand list that
    was nothing but redirects. Each dropped the stage silently. The walk now
    reports `_UNREAD_PAYLOAD` instead, which the floor gates exactly as it
    already gates a payload nested too deep to follow.
    """

    heads = [args[0] for args, _cwd, _writes in _invocations(command)]

    assert _UNREAD_PAYLOAD in heads
    assert classify_action("bash", {"command": command}, boundary)[0] is not Tier.IN_PROJECT_WRITE


def test_a_blank_stage_is_still_nothing():
    """The guard must not invent a payload where there is genuinely no text."""

    assert _invocations("npm test ;;") == [(["npm", "test"], None, [])]
    assert _invocations("   ") == []


# --------------------------------------------------------------------------
# Every spelling of "send both streams to this file"
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("command", "target"),
    [
        ("npm test &> ~/.bashrc", "~/.bashrc"),
        ("npm test &>> /etc/profile.d/x.sh", "/etc/profile.d/x.sh"),
        ("npm test >& ~/.bashrc", "~/.bashrc"),
        ("npm test >| ~/.bashrc", "~/.bashrc"),
        ("npm test > ~/.bashrc", "~/.bashrc"),
        ("npm test >~/.bashrc", "~/.bashrc"),
        ("npm test 2>> ~/.bashrc", "~/.bashrc"),
    ],
)
def test_a_merged_redirect_still_names_the_file_it_overwrites(command, target):
    """`&>` is the commonest single-file capture of both streams.

    It was never recorded, for two reasons at once: the lone `&` was split off
    as a background separator before the redirect was ever looked at, leaving
    a headless `> ~/.bashrc` stage that contributed nothing, and `>|` was cut
    as a pipe for the same kind of reason. So the floor on overwriting a file
    outside the project depended on which of five spellings was used.
    """

    writes = [w for _args, _cwd, ws in _invocations(command) for w in ws]

    assert target in writes


@pytest.mark.parametrize(
    "command",
    [
        "npm test &> ~/.bashrc",
        "npm test &>> /etc/profile.d/x.sh",
        "npm test >& ~/.bashrc",
        "npm test >| ~/.bashrc",
    ],
)
def test_a_merged_redirect_outside_the_project_floors_like_a_plain_one(
    command, boundary
):
    tier, _ = classify_action("bash", {"command": command}, boundary)

    assert tier is Tier.FLOOR


@pytest.mark.parametrize(
    "command",
    ["npm test &> build/log.txt", "npm test > build/log.txt", "npm test &> /dev/null"],
)
def test_a_merged_redirect_inside_the_project_is_still_ordinary(command, boundary):
    """Capturing a build log is the reason this spelling is common."""

    tier, _ = classify_action("bash", {"command": command}, boundary)

    assert tier is Tier.IN_PROJECT_WRITE


@pytest.mark.parametrize("token", [">&1", "2>&1", ">&-", "1>&2"])
def test_duplicating_a_descriptor_names_no_file(token):
    """`2>&1` is punctuation. Reading `1` as a filename would floor every one."""

    assert redirect_targets(["npm", "test", token]) == []


