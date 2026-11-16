from __future__ import annotations

from contextvars import ContextVar

MANAGER_CHAT_PREFIX = "manager_"


def is_manager_chat_id(chat_id: str) -> bool:
    return chat_id.startswith(MANAGER_CHAT_PREFIX)


# Turns Space Assistant runs for itself: a worker update, the resumption of an
# interrupted one, and a progress check. A person's message interrupts them.
BACKGROUND_SUBMISSION_PREFIXES = ("sub_manager_feedback_", "sub_manager_resume_", "sub_manager_check_")


def is_background_submission(submission_id: str | None) -> bool:
    return bool(submission_id) and str(submission_id).startswith(BACKGROUND_SUBMISSION_PREFIXES)


observation_only: ContextVar[bool] = ContextVar("manager_observation_only", default=False)
