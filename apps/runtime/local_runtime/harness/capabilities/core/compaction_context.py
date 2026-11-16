"""Capability state that must survive conversation compaction.

Compaction replaces the agent's history with a summary. A capability whose
state the model still needs afterwards (the unfinished todo list, for example)
implements ``compaction_context``; the text is stored on the compaction marker
and shown to the model right after the summary.
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Protocol, runtime_checkable

import structlog

logger = structlog.get_logger(__name__)


@runtime_checkable
class CompactionContextProvider(Protocol):
    async def compaction_context(self) -> str | None: ...


async def collect_compaction_context(capabilities: Iterable[object] | None) -> str | None:
    """Join every provider's text; ``None`` when none has anything to carry.

    A failing provider is skipped rather than failing the compaction.
    """
    texts: list[str] = []
    for capability in capabilities or ():
        if not isinstance(capability, CompactionContextProvider):
            continue
        try:
            text = await capability.compaction_context()
        except Exception:
            logger.warning(
                "Compaction context provider failed",
                capability=type(capability).__name__,
                exc_info=True,
            )
            continue
        if text:
            texts.append(text)
    return "\n\n".join(texts) or None
