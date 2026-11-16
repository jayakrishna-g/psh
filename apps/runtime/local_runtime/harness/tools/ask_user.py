"""Ask-user toolset — pauses the agent and asks the user one or more questions.

Uses the **deferred-tool / approval** pipeline (same one safecmd uses), not
MCP elicitation. The tool is marked ``requires_approval=True``; pydantic-ai
emits it as ``DeferredToolRequests``. ``local_runtime.harness.tools.approval``
then forwards it to the desktop client as an ``approval_request`` event, the
desktop renders the question(s) inside ``ApprovalSheet``, and the user's
answers come back under ``ApprovalResponseMessage.answers`` (a separate
channel from safecmd's ``decisions``). The runtime maps the answers into
``ToolApproved.override_args`` so when the run resumes pydantic-ai re-invokes
this tool with ``answers`` populated and the body returns them.

Cancel maps to ``ToolDenied("User cancelled.")``.
"""

from __future__ import annotations

from typing import Annotated, Any

from local_runtime.schemas.elicitation import Question
from pydantic import BeforeValidator
from pydantic_ai.toolsets import FunctionToolset


def _as_list(value: Any) -> Any:
    """Accept one question where a list belongs.

    Same reasoning as the loose shapes on ``Question`` itself: a wrong shape
    here is a ValidationError, which spends one of this tool's three retries,
    and three of them kill the turn instead of asking anything (#293). The
    declared type stays ``list[Question]`` so the schema the model is given
    still asks for an array -- this only catches it when the model sends a
    single object or string anyway.
    """

    if isinstance(value, (str, dict)):
        return [value]
    return value


QuestionList = Annotated[list[Question], BeforeValidator(_as_list)]


def build_ask_user_toolset() -> FunctionToolset:
    """Return a FunctionToolset with the ``ask_user_question`` tool."""
    tools = FunctionToolset()

    @tools.tool_plain(requires_approval=True)
    async def ask_user_question(
        questions: QuestionList,
        answers: list[str] | None = None,
    ) -> list[str]:
        """Ask the user one or more clarifying questions before proceeding.

        Use this when:
        - You need to choose between multiple valid approaches.
        - The user's intent is ambiguous.
        - A risky or irreversible action requires explicit confirmation.
        - You need information only the user can provide.

        Prefer asking over guessing — a well-formed question is more useful
        than a confidently wrong action.

        You may ask several related questions in a single call by passing
        multiple ``Question`` objects in ``questions``. The user sees them
        together in one panel and answers them in order; you receive a
        parallel list of answers (one per question, same order).

        For each question, pass ``options`` if you can enumerate the likely
        answers — they render as buttons. If one option is clearly the right
        default, set ``recommended`` to that exact option string and the UI
        will tag it with a "(Recommended)" badge so the user can accept your
        suggestion in one click. Set ``multiple=True`` when the user may
        choose more than one option. Multiple selections are returned together
        as a comma-separated answer string.

        Args:
            questions: One or more questions to present together.
            answers: Internal — populated by the runtime via
                ``ToolApproved.override_args`` once the user submits. Do not
                set when calling this tool.

        Returns:
            A list of answer strings, one per question, in the same order
            as ``questions``. If the user cancels, the agent receives a
            ``ToolDenied("User cancelled.")`` message via the standard
            deferred-tool denial path instead of this return value.
        """
        return list(answers or [])

    return tools
