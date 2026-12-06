"""The reconnect log has to name the failure, not the machinery around it.

Issue #301: an approval wait of about an hour left the per-chat desktop MCP
pool stale, and every reconnect for the next hour logged exactly this and
nothing else:

    MCP reconnect failed  alias=desktop::ws_...::chat_...
        error='unhandled errors in a TaskGroup (1 sub-exception)'  failures=4

anyio runs the connect inside a task group, so the real error arrives wrapped
and `str(exc)` describes the wrapper. The cause was never written down, which
is why the issue could only be guessed at -- by the automated triage and by a
human reading the same log.
"""

from __future__ import annotations

from cairnly_sdk.mcp.pool import describe_exception


def test_the_wrapper_message_is_replaced_by_the_real_cause() -> None:
    """The exact shape from #301."""

    group = BaseExceptionGroup("unhandled errors in a TaskGroup", [
        ConnectionRefusedError("[Errno 61] Connect call failed"),
    ])

    described = describe_exception(group)

    assert "TaskGroup" not in described
    assert "ConnectionRefusedError" in described
    assert "Errno 61" in described


def test_every_cause_in_a_multi_error_group_is_reported() -> None:
    """One sub-exception is the common case; reporting only the first would
    hide the others when it is not."""

    group = BaseExceptionGroup("boom", [
        TimeoutError("read timed out"),
        OSError("socket closed"),
    ])

    described = describe_exception(group)

    assert "TimeoutError: read timed out" in described
    assert "OSError: socket closed" in described


def test_nested_groups_are_flattened() -> None:
    """anyio nests groups when a child task group fails inside a parent."""

    inner = BaseExceptionGroup("inner", [ValueError("bad handshake")])
    outer = BaseExceptionGroup("outer", [inner])

    assert "ValueError: bad handshake" in describe_exception(outer)


def test_a_plain_exception_is_passed_through_with_its_type() -> None:
    assert describe_exception(RuntimeError("nope")) == "RuntimeError: nope"


def test_an_exception_with_no_message_still_names_its_type() -> None:
    """`str(exc)` is empty for a bare raise; a blank log line helps nobody."""

    assert describe_exception(KeyError()) == "KeyError"


def test_duplicate_causes_are_reported_once() -> None:
    """A group of N identical timeouts should not produce N identical clauses."""

    group = BaseExceptionGroup("boom", [TimeoutError("t"), TimeoutError("t")])

    assert describe_exception(group) == "TimeoutError: t"


def test_pathological_nesting_cannot_hang_the_logger() -> None:
    """Depth is bounded: logging must never become the thing that breaks."""

    exc: BaseException = ValueError("leaf")
    for _ in range(50):
        exc = BaseExceptionGroup("wrap", [exc])

    described = describe_exception(exc)

    assert isinstance(described, str) and described


def test_truncation_is_visible_rather_than_silent() -> None:
    """A group can mix shallow and deep leaves. Returning quietly past the
    depth bound renders a partial cause list that reads as the whole story --
    and the `str(exc)` fallback only fires when *nothing* was collected, so
    the operator would have no way to tell."""

    deep: BaseException = ValueError("the real cause, buried")
    for _ in range(8):
        deep = ExceptionGroup("wrapper", [deep])
    mixed = ExceptionGroup("outer", [ConnectionRefusedError("port 41235 refused"), deep])

    described = describe_exception(mixed)

    assert "port 41235 refused" in described, "the shallow leaf still renders"
    assert "truncated" in described, "and the cut is named"


def test_nothing_is_marked_truncated_when_the_walk_completes() -> None:
    """The marker has to mean something, so it must not appear on normal input."""

    described = describe_exception(
        ExceptionGroup("outer", [ConnectionRefusedError("refused"), TimeoutError()])
    )

    assert "truncated" not in described
    assert "ConnectionRefusedError: refused" in described
