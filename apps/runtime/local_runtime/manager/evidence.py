"""Bounded readable evidence shared by Coordinator history tools."""

from itertools import chain
from typing import Any

READ_BUDGET = 24_000


def readable_details(value: Any, limit: int) -> tuple[str, bool]:
    """Preserve text/newlines instead of embedding escaped JSON inside JSON."""
    stack = [iter((value,))]
    pieces: list[str] = []
    remaining = limit
    for _ in range(4_000):
        if not stack:
            return "\n".join(pieces), False
        try:
            item = next(stack[-1])
        except StopIteration:
            stack.pop()
            continue
        if isinstance(item, dict):
            stack.append(iter(chain.from_iterable(item.items())))
        elif isinstance(item, list | tuple):
            stack.append(iter(item))
        else:
            text = str(item) if item is not None else "null"
            separator = 1 if pieces else 0
            if remaining <= separator:
                return "\n".join(pieces), True
            remaining -= separator
            pieces.append(text[:remaining])
            if len(text) > remaining:
                return "\n".join(pieces), True
            remaining -= len(text)
    return "\n".join(pieces), True
