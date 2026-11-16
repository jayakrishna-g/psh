"""Custom tools for the SDK smoke app.

Plain, top-level, importable functions: the SDK hands each one to a stdio MCP
server child process that imports this module by name, so nothing here may be a
closure, a lambda or a bound method.
"""

from __future__ import annotations


def word_count(text: str) -> dict[str, object]:
    """Count the words and characters in a piece of text.

    Args:
        text: The text to measure.
    """

    words = text.split()
    return {
        "text": text,
        "words": len(words),
        "characters": len(text),
        "longest_word": max(words, key=len) if words else "",
    }
