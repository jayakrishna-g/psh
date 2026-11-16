"""The error a task raises when it asked for a checkout and could not get one.

Its own module because two places need it and one imports the other:
``service_worktrees`` raises it, and ``service`` catches it to fail the run with
a readable reason. Keeping it in ``service`` would make the mixin import the
module that imports the mixin.
"""

from __future__ import annotations


class WorktreeUnavailable(Exception):
    """A task asked for a checkout of its own and one could not be made.

    Raised rather than falling back to the workspace folder: the point of the
    setting is that a run must not write there.
    """

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason
