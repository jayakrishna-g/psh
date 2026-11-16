"""Goal mode: one completion condition, carried across turns.

`models` is what a goal is, `store` is where it lives and the rule that two
writers cannot clobber it, `evidence` is what the judge is shown, `evaluator`
is the second model that decides whether it is met, and `loop` is the control
flow that uses both.
"""

from local_runtime.chat.goal.context import (
    GOAL_CONTEXT_KIND,
    goal_compaction_focus,
    goal_context,
    goal_notice,
    goal_runtime_event,
)
from local_runtime.chat.goal.evaluator import (
    INSTRUCTIONS,
    GoalEvaluator,
    GoalVerdictAnswer,
    build_request,
    model_for_chat,
)
from local_runtime.chat.goal.evidence import (
    goal_evidence,
    work_summary,
)
from local_runtime.chat.goal.failures import (
    FailureAction,
    TurnFailure,
    classify_turn_failure,
)
from local_runtime.chat.goal.loop import (
    TASKS_UNREADABLE,
    RoundOutcome,
    advance,
    checkin_prompt,
    resume_prompt,
    retry_prompt,
    retry_wait,
    running_task_lines,
)
from local_runtime.chat.goal.models import (
    CHECKIN_BACKOFF_CAP,
    CHECKIN_MINUTES,
    DEFAULT_MAX_ROUNDS,
    EVALUATION_FAILURE_LIMIT,
    MAX_OBJECTIVE_CHARS,
    MAX_REASON_CHARS,
    NO_PROGRESS_LIMIT,
    RETRY_LIMIT,
    GoalPhase,
    GoalRecord,
    GoalVerdict,
    Verdict,
)
from local_runtime.chat.goal.status import status_payload
from local_runtime.chat.goal.store import (
    METADATA_KEY,
    GoalConflict,
    GoalStore,
    StaleGoalRevision,
)

__all__ = [
    "FailureAction",
    "TurnFailure",
    "classify_turn_failure",
    "DEFAULT_MAX_ROUNDS",
    "EVALUATION_FAILURE_LIMIT",
    "INSTRUCTIONS",
    "MAX_OBJECTIVE_CHARS",
    "MAX_REASON_CHARS",
    "CHECKIN_BACKOFF_CAP",
    "CHECKIN_MINUTES",
    "RETRY_LIMIT",
    "METADATA_KEY",
    "NO_PROGRESS_LIMIT",
    "GoalConflict",
    "GoalEvaluator",
    "GoalPhase",
    "GoalRecord",
    "GoalStore",
    "GoalVerdict",
    "GoalVerdictAnswer",
    "RoundOutcome",
    "StaleGoalRevision",
    "Verdict",
    "advance",
    "TASKS_UNREADABLE",
    "checkin_prompt",
    "GOAL_CONTEXT_KIND",
    "goal_compaction_focus",
    "goal_context",
    "goal_notice",
    "goal_runtime_event",
    "resume_prompt",
    "retry_prompt",
    "retry_wait",
    "running_task_lines",
    "status_payload",
    "build_request",
    "goal_evidence",
    "model_for_chat",
    "work_summary",
]
