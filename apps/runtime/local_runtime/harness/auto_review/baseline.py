"""Narrowing the allowlist when auto mode starts.

A user's ``.cairnly/permissions.json`` is written for a session they are watching.
``execute: npm run* → allow`` is a reasonable thing to have there: they are at
the keyboard, they see what runs. Carrying that rule into an unattended run
means every ``npm run <anything>`` — including a script the agent just wrote
into ``package.json`` — executes without ever reaching the classifier.

So entering auto mode *drops* the broad allow rules and keeps the narrow ones.
A rule that names a specific operation ("allow ``ruff format*``") still means
what it meant. A rule that hands over an interpreter, a shell, or a package
manager's script runner does not survive, because what it actually authorizes
is "arbitrary code", and that is the one thing auto mode must not inherit as
pre-approved.

Only ``allow`` rules are ever dropped. ``deny`` and ``ask`` are untouched:
narrowing may only ever make the session stricter.
"""

from __future__ import annotations

import logging
import re
import shlex
from dataclasses import dataclass

from local_runtime.harness.permissions import (
    EXECUTE_LIKE_TOOLS,
    PermissionEvaluator,
    PermissionRule,
)

logger = logging.getLogger(__name__)

__all__ = ["DroppedRule", "narrow_for_auto_mode", "is_too_broad_for_auto_mode"]


# Running one of these with unconstrained arguments is running arbitrary code,
# whatever the rule's author had in mind when they wrote it.
_INTERPRETERS = frozenset(
    {
        "sh", "bash", "zsh", "fish", "dash", "ksh", "csh",
        "python", "python2", "python3", "py", "uv", "uvx", "pipx",
        "node", "nodejs", "deno", "bun", "npx", "pnpx",
        "ruby", "irb", "perl", "php", "lua", "tclsh",
        "osascript", "powershell", "pwsh", "cmd",
        "eval", "exec", "source", "env", "xargs", "nohup", "sudo", "doas",
    }
)

# Package managers whose *script* subcommand runs whatever the repo declares —
# which the agent can edit. ``npm ci`` is fine; ``npm run*`` is not.
_SCRIPT_RUNNERS: tuple[tuple[str, frozenset[str]], ...] = (
    ("npm", frozenset({"run", "run-script", "exec", "start", "test"})),
    ("pnpm", frozenset({"run", "exec", "dlx", "start", "test"})),
    ("yarn", frozenset({"run", "dlx", "start", "test"})),
    ("bun", frozenset({"run", "x", "start", "test"})),
    ("cargo", frozenset({"run", "install"})),
    ("go", frozenset({"run", "generate"})),
    ("make", frozenset()),  # every target is a shell script
    ("just", frozenset()),
    ("task", frozenset()),
    ("rake", frozenset()),
    ("poetry", frozenset({"run"})),
    ("pdm", frozenset({"run"})),
    ("hatch", frozenset({"run"})),
    ("nx", frozenset({"run"})),
    ("turbo", frozenset({"run"})),
)

# Multi-purpose tools whose bare wildcard spans subcommands the safety floor
# exists to catch. `git*` is the clearest case: it reads as "let it use git",
# but it also authorizes `git push --force origin master`. The floor would stop
# that — except an `allow` rule means the reviewer is never consulted at all,
# so the floor never runs. Narrowed here instead.
#
# Deliberately a list rather than a heuristic. "Any bare verb plus a wildcard"
# was the first attempt and it swept up `pytest*` and `ruff*`, which are
# precisely the narrow rules that are supposed to survive.
_MULTI_PURPOSE = frozenset(
    {
        "git", "gh", "glab", "hub",
        "docker", "podman", "docker-compose", "kubectl", "helm", "terraform",
        "aws", "gcloud", "az", "doctl", "flyctl", "heroku", "vercel", "netlify",
        "systemctl", "service", "launchctl", "crontab",
        "psql", "mysql", "mongo", "mongosh", "redis-cli", "sqlite3",
        "ssh", "scp", "rsync", "sftp", "curl", "wget",
        "pip", "pip3", "gem", "apt", "apt-get", "brew", "dnf", "yum", "pacman",
        "chmod", "chown", "rm", "mv", "dd", "mkfs",
    }
)

_WILDCARD = re.compile(r"[*?\[]")


@dataclass(frozen=True)
class DroppedRule:
    """One allow rule that did not survive auto-mode entry."""

    rule: PermissionRule
    reason: str


def _literal_prefix(pattern: str) -> str:
    """The part of the pattern before its first wildcard.

    ``git rev-parse*`` → ``git rev-parse``. That prefix is everything the rule
    actually pins down; the rest is whatever the agent chooses.
    """

    match = _WILDCARD.search(pattern)
    return pattern if match is None else pattern[: match.start()]


def _tokens(text: str) -> list[str]:
    try:
        return shlex.split(text)
    except ValueError:
        return text.split()


def is_too_broad_for_auto_mode(rule: PermissionRule) -> str | None:
    """Reason this allow rule must not carry into auto mode, or ``None``.

    Judged on the rule's *literal prefix* — what it genuinely constrains —
    rather than on the pattern text, so ``python*`` and ``python -c *`` are
    both recognized as "run arbitrary python".
    """

    if rule.action != "allow":
        return None
    if rule.tool not in EXECUTE_LIKE_TOOLS and rule.tool != "*":
        # Non-shell tools are constrained by their own argument shape; a broad
        # `read_file: *` does not execute anything.
        return None

    prefix = _literal_prefix(rule.pattern).strip()
    if not prefix:
        return "blanket shell access"

    tokens = _tokens(prefix)
    if not tokens:
        return "blanket shell access"

    program = tokens[0].rsplit("/", 1)[-1].lower()
    if program in _INTERPRETERS:
        return f"`{program}` with unconstrained arguments is arbitrary code"

    for runner, subcommands in _SCRIPT_RUNNERS:
        if program != runner:
            continue
        if not subcommands:
            return f"`{program}` targets are project-defined scripts"
        # `npm` alone, wildcarded, covers `npm run` too.
        if len(tokens) < 2:
            return f"`{program}` with unconstrained arguments covers its script runner"
        if tokens[1].lower() in subcommands:
            return f"`{program} {tokens[1]}` runs project-defined scripts"

    # `git*` authorizes every subcommand git has, destructive ones included.
    # Pinning even one more token ("git status*") makes it narrow again.
    if program in _MULTI_PURPOSE and len(tokens) < 2 and _WILDCARD.search(rule.pattern):
        return f"`{program}` with unconstrained arguments covers every subcommand"

    return None


def narrow_for_auto_mode(
    evaluator: PermissionEvaluator | None,
) -> tuple[PermissionEvaluator | None, list[DroppedRule]]:
    """Return an auto-mode view of the rules, plus what it dropped.

    The view is a copy: the user's file is not rewritten, and leaving auto mode
    restores the original behaviour with no cleanup.
    """

    if evaluator is None:
        return None, []

    kept: list[PermissionRule] = []
    dropped: list[DroppedRule] = []
    for rule in evaluator.rules:
        reason = is_too_broad_for_auto_mode(rule)
        if reason is None:
            kept.append(rule)
        else:
            dropped.append(DroppedRule(rule, reason))

    if not dropped:
        return evaluator, []

    logger.info(
        "auto mode narrowed the allowlist: dropped %d broad allow rule(s)", len(dropped)
    )
    narrowed = PermissionEvaluator(
        rules=kept,
        project_file=evaluator.project_file,
        execute_policy=evaluator.execute_policy,
        read_only_execute=evaluator.read_only_execute,
        workspace_root=evaluator.workspace_root,
    )
    return narrowed, dropped
