"""What Scratchpad shares with its callers: limits, content, errors and resolvers."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

from local_runtime.scratchpad.schema import (
    ScratchpadConversationCandidate,
    ScratchpadProviderAvailability,
    ScratchRef,
)


@dataclass(frozen=True, slots=True)
class ScratchpadLimits:
    max_item_bytes: int = 50 * 1024 * 1024
    max_items_per_draft: int = 20
    max_local_bytes_per_draft: int = 200 * 1024 * 1024

    def __post_init__(self) -> None:
        if (
            self.max_item_bytes < 1
            or self.max_items_per_draft < 1
            or self.max_local_bytes_per_draft < 1
        ):
            raise ValueError("Scratchpad limits must be positive")


@dataclass(frozen=True, slots=True)
class ScratchpadImageContent:
    path: Path
    media_type: str


@dataclass(frozen=True, slots=True)
class ScratchpadLocalContent:
    path: Path
    media_type: str
    display_name: str


@dataclass(frozen=True, slots=True)
class ScratchpadConversationSnapshot:
    """Runtime-authenticated, user-visible transcript ready for staging."""

    display_name: str
    content: bytes


class ScratchpadError(RuntimeError):
    """Expected domain failure suitable for a structured HTTP error."""

    def __init__(self, code: str, message: str, *, status_code: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code

    def detail(self) -> dict[str, str]:
        return {"code": self.code, "message": self.message}


ProviderAvailabilityResolver = Callable[
    [str],
    Awaitable[Sequence[ScratchpadProviderAvailability]],
]


CurrentUserResolver = Callable[[], Awaitable[str]]


ChatOwnershipResolver = Callable[[str], Awaitable[tuple[str, str]]]


ExternalReferenceAuthorizer = Callable[
    [str, str, Sequence[ScratchRef]],
    Awaitable[None],
]


ConversationSnapshotResolver = Callable[
    [str, str],
    Awaitable[ScratchpadConversationSnapshot],
]


ConversationCatalogResolver = Callable[
    [str | None, int],
    Awaitable[Sequence[ScratchpadConversationCandidate]],
]
