"""Shared exception helpers.

anyio task groups (pydantic-ai's agent graph, MCP transports, httpx) wrap
failures in ``BaseExceptionGroup`` — often nested — whose ``str()`` is the
useless ``"unhandled errors in a TaskGroup (1 sub-exception)"``. Any code that
logs, classifies, or serializes a stream exception must unwrap to the real
leaf first, or the actual cause (``ConnectError``, ``ClosedResourceError``,
``McpError``, ``UserError``…) is silently destroyed.
"""

from __future__ import annotations

from collections.abc import Iterator
from typing import TypeVar

_E = TypeVar("_E", bound=BaseException)


def find_exception(exc: BaseException, kind: type[_E]) -> _E | None:
    """Find a typed error preserved inside SDK wrappers or exception groups."""
    pending, seen = [exc], set()
    while pending:
        current = pending.pop()
        if id(current) in seen:
            continue
        seen.add(id(current))
        if isinstance(current, kind):
            return current
        if isinstance(current, BaseExceptionGroup):
            pending.extend(reversed(current.exceptions))
        cause = current.__cause__ or current.__context__
        if cause is not None:
            pending.append(cause)
    return None


def iter_leaf_exceptions(exc: BaseException) -> Iterator[BaseException]:
    """Yield the non-group leaf exceptions of *exc*, recursing into nested
    ``BaseExceptionGroup``s. A non-group exception yields itself."""
    if isinstance(exc, BaseExceptionGroup):
        for sub in exc.exceptions:
            yield from iter_leaf_exceptions(sub)
    else:
        yield exc


def primary_leaf(exc: BaseException) -> BaseException:
    """The most diagnostic leaf of *exc*: the first non-``CancelledError``
    leaf, falling back to the first leaf, falling back to *exc* itself."""
    import asyncio

    leaves = list(iter_leaf_exceptions(exc))
    if not leaves:
        return exc
    for leaf in leaves:
        if not isinstance(leaf, asyncio.CancelledError):
            return leaf
    return leaves[0]


def describe_exception(exc: BaseException, *, _max_depth: int = 4) -> str:
    """A message that names the failure, not the machinery that wrapped it.

    anyio runs the MCP connect inside a task group, so a connect error arrives
    as an ExceptionGroup and ``str(exc)`` is "unhandled errors in a TaskGroup
    (1 sub-exception)" -- accurate and useless. Issue #301 sat undiagnosed for
    exactly that reason: every reconnect attempt logged that one sentence, over
    and over, and the real cause was never written down anywhere.

    Flattens nested groups and names each leaf by type, de-duplicated and in
    order, so the log says what actually broke.
    """

    leaves: list[str] = []

    def walk(error: BaseException, depth: int) -> None:
        if depth > _max_depth:
            # Named, not dropped. A group mixing shallow and deep leaves would
            # otherwise render a partial cause list that reads as complete, and
            # the `str(exc)` fallback below only fires when *nothing* was
            # collected -- so the operator would never know anything was cut.
            leaves.append("… (nesting truncated)")
            return
        if isinstance(error, BaseExceptionGroup):
            for sub in error.exceptions:
                walk(sub, depth + 1)
            return
        text = str(error).strip()
        leaves.append(f"{type(error).__name__}: {text}" if text else type(error).__name__)

    walk(exc, 0)
    if not leaves:
        return str(exc)
    return "; ".join(dict.fromkeys(leaves))


def output_retries_exhausted(exc: BaseException) -> bool:
    """Whether ``exc`` is pydantic-ai giving up on output validation.

    An ``UnexpectedModelBehavior`` reading "Exceeded maximum output retries
    (N)". Agents treat it as an empty final answer when the run already did
    tool work. Matched by type name and text so this module does not need
    pydantic-ai, which is the SDK's optional ``agent`` extra.
    """
    return type(exc).__name__ == "UnexpectedModelBehavior" and (
        "Exceeded maximum output retries" in str(exc)
    )
