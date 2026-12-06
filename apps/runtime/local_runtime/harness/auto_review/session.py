"""Assembling one session's reviewer.

One function so there is a single place where auto mode is turned on, and one
rule enforced there: **auto mode is only ever a relaxation of an approval that
was already going to be asked for.** It is refused outright when there is no
permission evaluator (``dangerous-edit``, which has no approvals to relax) and
it is off unless the caller explicitly asks for it.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

from local_runtime.harness.auto_review.audit import AutoReviewLog
from local_runtime.harness.auto_review.baseline import DroppedRule, narrow_for_auto_mode
from local_runtime.harness.auto_review.budget import DenialBudget
from local_runtime.harness.auto_review.cache import ReviewCache
from local_runtime.harness.auto_review.consent_store import ConsentStore
from local_runtime.harness.auto_review.model import DirectReviewModel
from local_runtime.harness.auto_review.payloads import PayloadLedger
from local_runtime.harness.auto_review.prompts import load_review_prompt
from local_runtime.harness.auto_review.reviewer import AutoReviewer
from local_runtime.harness.auto_review.settings import (
    load_auto_review_settings,
    prompt_search_paths,
)

logger = logging.getLogger(__name__)

__all__ = ["build_auto_reviewer", "narrow_for_auto_mode", "DroppedRule"]


def build_auto_reviewer(
    *,
    enabled: bool,
    workspace_root: Path | None,
    review_model: Any | None,
    log: AutoReviewLog | None = None,
    incognito: bool = False,
) -> AutoReviewer | None:
    """Build the session reviewer, or ``None`` when auto mode should not run.

    ``review_model`` is a pydantic-ai model (or anything satisfying
    ``ReviewModel``). Without one there is nothing to delegate to, so auto mode
    stays off rather than silently approving on a tier check alone.
    """

    if not enabled:
        return None
    if review_model is None:
        logger.info("auto mode requested but no review model is configured; staying off")
        return None

    settings = load_auto_review_settings(workspace_root)
    model = (
        review_model
        if hasattr(review_model, "complete")
        else DirectReviewModel(model=review_model)
    )
    # Defaults to <workspace>/.cairnly/auto-review-log.jsonl. Without this the
    # log was write-only: nothing held a reference, so everything auto mode
    # decided on the user's behalf was unreadable afterwards.
    #
    # Incognito keeps it in memory only. That mode exists to leave no local
    # trace, and a file listing every command the agent ran is exactly the
    # trace the user meant to avoid — the two features would otherwise
    # contradict each other on disk. The accountability record still exists for
    # the life of the session; it just does not outlive it.
    if log is not None:
        audit = log
    elif incognito:
        audit = AutoReviewLog()
    else:
        audit = AutoReviewLog.for_workspace(workspace_root)

    # Kept approvals, for the same reason the log is on disk: a decision the
    # user made is worth more than one session. Incognito keeps none, on the
    # same argument -- that mode exists to leave no local trace, and a file
    # naming commands the user approved is exactly such a trace.
    #
    # Scopes only, and that is enforced at the point of writing: an approval
    # that reached past the safety floor leaves no scope behind, so a delete or
    # a force push is asked again in a new session no matter what is kept here.
    consent_store = ConsentStore.for_workspace(
        None if incognito else workspace_root,
        enabled=settings.remember_approvals and not incognito,
    )

    reviewer = AutoReviewer(
        model=model,
        payloads=PayloadLedger(),
        # Same lifetime as the ledger and the budget: one per chat, so a
        # session stops re-asking the classifier the same question.
        cache=ReviewCache(),
        boundary=settings.boundary(workspace_root),
        prompt=load_review_prompt(prompt_search_paths(workspace_root)),
        budget=DenialBudget(
            max_consecutive=settings.max_consecutive_denials,
            max_total=settings.max_total_denials,
        ),
        enabled=True,
        trust_mcp_read_only_hint=settings.trust_mcp_read_only_hint,
        audit=audit,
        on_decision=audit.record,
        consent_store=consent_store,
    )
    reviewer.load_kept_approvals()
    return reviewer
