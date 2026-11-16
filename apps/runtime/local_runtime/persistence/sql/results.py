"""Typed access to what SQLAlchemy results report."""

from __future__ import annotations

from typing import Any, cast

from sqlalchemy import CursorResult, Result


def affected_rows(result: Result[Any]) -> int:
    """Rows an UPDATE or DELETE matched.

    ``AsyncSession.execute`` is typed as returning a ``Result``; for a DML
    statement it is a ``CursorResult``, which carries the count.
    """
    return cast(CursorResult[Any], result).rowcount
