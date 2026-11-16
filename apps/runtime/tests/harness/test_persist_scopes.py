"""Persist scopes for a command whose second token is a flag.

Reported: approving one Langfuse call did not stop the next one asking. The
scopes on offer for

    npx -y langfuse-cli --host https://langfuse.example.com \
        api observations list --limit 3 --json

were `npx*` and `npx -y*` -- both of which mean "any npx package" -- plus the
exact command. So the only safe pick did not cover the next call with a
different `--limit`, and the user was asked again.

Kept in its own file because `test_permissions.py` cannot run without the
`safecmd` extractor, and these assertions do not need it.
"""

from __future__ import annotations

import fnmatch

from local_runtime.harness.permissions import suggest_persist_patterns

LANGFUSE = (
    "npx -y langfuse-cli --host https://langfuse.example.com "
    "api observations list --limit 3 --json"
)
LANGFUSE_SIBLING = (
    "npx -y langfuse-cli --host https://langfuse.example.com "
    "api traces list --limit 50 --json"
)


def _patterns(command: str) -> list[str]:
    return [
        option["pattern"]
        for option in suggest_persist_patterns("execute", {"command": command})
    ]


def test_a_flagged_command_offers_the_scope_the_user_means() -> None:
    assert "npx*langfuse-cli*" in _patterns(LANGFUSE)


def test_the_label_names_the_tool_not_the_flag() -> None:
    """The user has to be able to tell what they are agreeing to."""

    options = suggest_persist_patterns("execute", {"command": LANGFUSE})
    labels = {o["pattern"]: o["label"] for o in options}

    assert labels["npx*langfuse-cli*"] == "Any `npx langfuse-cli` command"


def test_that_scope_covers_siblings_but_not_other_packages() -> None:
    pattern = "npx*langfuse-cli*"

    assert fnmatch.fnmatchcase(LANGFUSE, pattern)
    assert fnmatch.fnmatchcase(LANGFUSE_SIBLING, pattern)
    # A different package under the same runner is a different decision.
    assert not fnmatch.fnmatchcase("npx -y some-other-tool --do-it", pattern)
    assert not fnmatch.fnmatchcase("npx create-react-app app", pattern)


def test_a_command_with_no_leading_flag_is_unchanged() -> None:
    """The existing two-token scope already names the subcommand there, so this
    must not add a second, redundant way to say the same thing."""

    patterns = _patterns("git rev-parse --show-toplevel")

    assert "git rev-parse*" in patterns
    assert not any("*" in p[:-1] for p in patterns if p.endswith("*")), patterns


def test_a_bare_flagged_command_offers_no_subject_scope() -> None:
    """Nothing but flags after the binary means there is no tool to name."""

    patterns = _patterns("ls -la")

    assert patterns == ["ls*", "ls -la*", "ls -la"]
    assert not any("*" in p[:-1] for p in patterns if p.endswith("*"))
