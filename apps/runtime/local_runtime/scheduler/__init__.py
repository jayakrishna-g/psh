"""Application scheduler: declare recurring work where it belongs.

    from local_runtime.scheduler import RetryableTaskError, scheduler

    @scheduler.cron(id="runtime.log_pruning", hour=3, minute=15)
    def prune_logs() -> None:
        ...
"""

from fastapi import Depends

from local_runtime.scheduler.app_scheduler import AppScheduler, scheduler
from local_runtime.scheduler.contracts import (
    JobTimeoutError,
    RetryableTaskError,
    TaskRegistrationError,
)
from local_runtime.scheduler.job_context import JobContext
from local_runtime.scheduler.job_state import JobState
from local_runtime.scheduler.runner import registered_ids, run_if_due, run_registered

__all__ = [
    "AppScheduler",
    "Depends",
    "JobContext",
    "JobState",
    "JobTimeoutError",
    "RetryableTaskError",
    "TaskRegistrationError",
    "registered_ids",
    "run_if_due",
    "run_registered",
    "scheduler",
]
