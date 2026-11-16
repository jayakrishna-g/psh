"""When a chat's history is compacted automatically.

A Runtime-wide preference (one per Space), kept in the Runtime's data
directory. History is compacted once a request's size (its messages,
instructions and tool definitions, as the provider counts them) reaches
``threshold_percent`` of the model's context window, or ``threshold_tokens``
when that is set and comes first. The token threshold keeps large-window models
from resending hundreds of thousands of tokens on every request before
compaction starts. Either is raised above what every request carries anyway
(``ContextTokenLedger.trigger_tokens``).
"""

from __future__ import annotations

from pathlib import Path

import structlog
from pydantic import BaseModel, ConfigDict, Field

from local_runtime.customization.preferences_file import PreferencesFile

logger = structlog.get_logger(__name__)

DEFAULT_THRESHOLD_PERCENT = 85
#: The trigger as a fraction of the context window, when nothing is configured.
DEFAULT_COMPACT_THRESHOLD = DEFAULT_THRESHOLD_PERCENT / 100

MIN_THRESHOLD_PERCENT = 50
MAX_THRESHOLD_PERCENT = 95
# The lowest setting accepted. The trigger it gives is still raised above the
# instructions and tools at run time, which this file cannot know.
MIN_THRESHOLD_TOKENS = 32_000
MAX_THRESHOLD_TOKENS = 10_000_000


class ContextCompactionPreferences(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    threshold_percent: int = Field(
        default=DEFAULT_THRESHOLD_PERCENT,
        strict=True,
        ge=MIN_THRESHOLD_PERCENT,
        le=MAX_THRESHOLD_PERCENT,
    )
    threshold_tokens: int | None = Field(
        default=None,
        strict=True,
        ge=MIN_THRESHOLD_TOKENS,
        le=MAX_THRESHOLD_TOKENS,
    )

    def compact_threshold(self, context_window: int | None) -> float:
        """The trigger as a fraction of ``context_window``, whichever comes first."""
        threshold = self.threshold_percent / 100
        if self.threshold_tokens is not None and context_window:
            threshold = min(threshold, self.threshold_tokens / context_window)
        return threshold


class ContextCompactionPreferencesStore(PreferencesFile[ContextCompactionPreferences]):
    def __init__(self, data_root: Path) -> None:
        super().__init__(
            data_root / "context-compaction-preferences.json",
            ContextCompactionPreferences,
        )


def load_context_compaction_preferences(data_root: Path) -> ContextCompactionPreferences:
    """The saved preferences, or the defaults when the file cannot be used."""
    try:
        return ContextCompactionPreferencesStore(data_root).read()
    except (OSError, ValueError) as exc:
        # Read at every turn start: one line, not a traceback each time.
        logger.warning("context_compaction_preferences_unreadable", error=str(exc)[:200])
        return ContextCompactionPreferences()
