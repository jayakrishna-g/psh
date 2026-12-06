"""Auto mode: a second model stands in for the human on routine approvals.

The layers, outermost first:

``toolset``   pre-approves a call the reviewer cleared, and only that
``session``   builds the reviewer for one chat
``reviewer``  floor → tier → budget → fast filter → full review
``policy``    the safety floor and the tiers, pure functions, no model
``context``   what the reviewer is allowed to see (user messages + payload)
``prompts``   the reviewer's prompt, versioned and GEPA-optimizable
``budget``    stop delegating when a run keeps hitting the boundary
``adaptive``  turn a user's countermand into a durable permission rule
``audit``     what ran unattended, for the user to review afterwards
``settings``  ``.cairnly/auto-review.json``

The invariant every layer preserves: auto mode can only turn an "ask" into a
"run". It never turns a "deny" into anything, and every failure — no model, a
timeout, an unparseable verdict, an exhausted budget — resolves to asking the
user, which is the behaviour auto mode replaced.
"""

from local_runtime.harness.auto_review.adaptive import Countermand, record_countermand
from local_runtime.harness.auto_review.audit import (
    LOG_FILENAME,
    AutoReviewLog,
    AutoReviewRecord,
)
from local_runtime.harness.auto_review.baseline import (
    DroppedRule,
    is_too_broad_for_auto_mode,
    narrow_for_auto_mode,
)
from local_runtime.harness.auto_review.budget import DenialBudget
from local_runtime.harness.auto_review.injection import (
    InjectionFinding,
    InjectionProbeToolset,
    scan_for_injection,
    wrap_with_injection_probe,
)
from local_runtime.harness.auto_review.payloads import PayloadLedger
from local_runtime.harness.auto_review.policy import (
    Tier,
    TrustBoundary,
    classify_action,
    floor_findings,
)
from local_runtime.harness.auto_review.prompts import ReviewPrompt, load_review_prompt
from local_runtime.harness.auto_review.reviewer import (
    AutoReviewer,
    ReviewModel,
    ReviewOutcome,
    review_action,
)
from local_runtime.harness.auto_review.session import build_auto_reviewer
from local_runtime.harness.auto_review.settings import (
    AutoReviewSettings,
    load_auto_review_settings,
)
from local_runtime.harness.auto_review.toolset import (
    AutoReviewToolset,
    denial_message,
    guard_external_toolset,
    wrap_with_auto_review,
)

__all__ = [
    "guard_external_toolset",
    "LOG_FILENAME",
    "wrap_with_injection_probe",
    "scan_for_injection",
    "narrow_for_auto_mode",
    "is_too_broad_for_auto_mode",
    "denial_message",
    "PayloadLedger",
    "InjectionProbeToolset",
    "InjectionFinding",
    "DroppedRule",
    "AutoReviewLog",
    "AutoReviewRecord",
    "AutoReviewSettings",
    "AutoReviewToolset",
    "AutoReviewer",
    "Countermand",
    "DenialBudget",
    "ReviewModel",
    "ReviewOutcome",
    "ReviewPrompt",
    "Tier",
    "TrustBoundary",
    "build_auto_reviewer",
    "classify_action",
    "floor_findings",
    "load_auto_review_settings",
    "load_review_prompt",
    "record_countermand",
    "review_action",
    "wrap_with_auto_review",
]
