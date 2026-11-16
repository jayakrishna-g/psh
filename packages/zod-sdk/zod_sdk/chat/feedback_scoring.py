"""Feedback score writer kept as a no-op (zero data retention).

``LangfuseFeedbackScoreWriter`` used to send each feedback rating, its
reasons and the sanitized comment to Langfuse as a score and dataset items.
Under zero data retention no user content leaves the process for
observability, so the writer now does nothing. The class and its method stay
so existing callers (the hosted web client) keep working; feedback itself is
still stored by ``ChatService``.
"""

from __future__ import annotations

from typing import Any

import structlog

from .models import ChatMessage, MessageFeedback

logger = structlog.get_logger(__name__)


class LangfuseFeedbackScoreWriter:
    """No-op feedback score writer; nothing is exported."""

    def __init__(self, client: Any | None = None) -> None:
        del client  # accepted for API compatibility; never used

    async def write_message_feedback_score(
        self,
        feedback: MessageFeedback,
        message: ChatMessage,
    ) -> None:
        del message
        logger.debug(
            "Feedback score export disabled (zero data retention)",
            feedback_id=feedback.feedback_id,
        )
