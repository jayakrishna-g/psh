"""Learning from a countermand.

Auto mode's failure mode is not a wrong block — that just costs a prompt — but
a wrong *allow*. When the user tells us an auto-approved action was unwanted,
the same action must not be auto-approved again. That is what makes the loop
adaptive rather than merely automatic.

The correction is written as an ordinary permission rule, into the same
``.cairnly/permissions.json`` the user already edits, because:

* it survives restarts and is visible where they would look for it
* it applies to *all* modes, not only auto — an action they called out stays
  gated even with auto off
* ``append_rule`` prepends, so the new rule beats any earlier ``allow``

Corrections are written as ``ask``, not ``deny``: the user said "not without
me", which is a request to be consulted, not to make it impossible. A ``deny``
would need a file edit to undo.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.permissions import (
    PermissionEvaluator,
    PermissionRule,
    default_persist_pattern,
)

logger = logging.getLogger(__name__)

__all__ = ["Countermand", "record_countermand"]


@dataclass(frozen=True)
class Countermand:
    """The outcome of learning from one correction."""

    learned: bool
    pattern: str | None
    tool: str
    message: str


def record_countermand(
    evaluator: PermissionEvaluator | None,
    tool_name: str,
    args: dict[str, Any] | None,
    *,
    scope_hint: str | None = None,
) -> Countermand:
    """Persist "ask me before doing this again" for an action.

    ``scope_hint`` lets a caller pin the rule to an exact command instead of the
    inferred family — use it when the user objected to a *specific* action and
    a family-wide rule would over-gate (objecting to ``git push --force`` should
    not start prompting for ``git status``).

    Never raises: this runs from a UI action, and failing to learn must not
    surface as an error on top of whatever the user was already unhappy about.
    """

    if evaluator is None:
        return Countermand(False, None, tool_name, "No permission file to write to.")

    pattern = scope_hint or default_persist_pattern(tool_name, args)
    if not pattern:
        return Countermand(
            False, None, tool_name, f"Could not derive a rule for `{tool_name}`."
        )

    try:
        evaluator.append_rule(PermissionRule(tool=tool_name, pattern=pattern, action="ask"))
    except Exception:  # see docstring
        logger.warning("could not persist auto-review countermand", exc_info=True)
        return Countermand(False, pattern, tool_name, "Could not save the rule.")

    return Countermand(
        True,
        pattern,
        tool_name,
        f"Cairnly will ask before running `{pattern}` again.",
    )
