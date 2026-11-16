"""#293: a mis-shaped `ask_user_question` call killed the turn.

The tool body cannot fail -- it is `return list(answers or [])`. The terminal
error in the report, "Tool 'ask_user_question' exceeded max retries count of 3",
comes from pydantic-ai's retry budget, and reading `tool_manager.py` that budget
is only ever spent by a `ValidationError`, a `ModelRetry`, or a `ToolRetryError`
(`failed_tools` is added to in exactly those three places -- notably *not* for a
`ToolDenied`, so the auto-mode "user is away" timeout does not consume one).

So a `questions` payload the schema refused, three times, ends the run. Asking a
question is read-only, so strictness here buys nothing and costs the whole turn.
These are the shapes models actually send; every one of them raised before.
"""

from __future__ import annotations

import pytest
from local_runtime.harness.tools.ask_user import build_ask_user_toolset
from local_runtime.schemas.elicitation import Question
from pydantic import TypeAdapter, ValidationError

QUESTIONS = TypeAdapter(list[Question])


@pytest.mark.parametrize(
    ("payload", "expected_question", "expected_options"),
    [
        ([{"question": "Which approach?"}], "Which approach?", None),
        (["Which approach?"], "Which approach?", None),
        ([{"text": "Which approach?"}], "Which approach?", None),
        ([{"prompt": "Which approach?"}], "Which approach?", None),
        ([{"title": "Which approach?"}], "Which approach?", None),
        ([{"label": "Which approach?"}], "Which approach?", None),
        ([{"message": "Which approach?"}], "Which approach?", None),
        ([{"question": "Pick", "options": "a, b"}], "Pick", ["a", "b"]),
        ([{"question": "Pick", "options": "a\nb"}], "Pick", ["a", "b"]),
        ([{"question": "Pick", "options": ("a", "b")}], "Pick", ["a", "b"]),
    ],
)
def test_the_shapes_models_send_are_accepted(
    payload: object, expected_question: str, expected_options: list[str] | None
) -> None:
    parsed = QUESTIONS.validate_python(payload)
    assert [q.question for q in parsed] == [expected_question]
    assert parsed[0].options == expected_options


def test_a_single_question_where_a_list_belongs_is_accepted() -> None:
    """Checked through the tool's own parameter validator, since the coercion
    lives on the annotation rather than on Question."""

    tool = build_ask_user_toolset().tools["ask_user_question"]
    validator = tool.function_schema.validator

    for payload in ({"question": "Which approach?"}, "Which approach?"):
        args = validator.validate_python({"questions": payload})
        assert [q.question for q in args["questions"]] == ["Which approach?"]


def test_a_question_with_no_text_at_all_is_still_refused() -> None:
    """Leniency about shape, not about substance: there is nothing to ask."""

    with pytest.raises(ValidationError):
        QUESTIONS.validate_python([{"options": ["a", "b"]}])


def test_the_model_is_still_shown_an_array_of_objects() -> None:
    """The coercion must not soften the schema -- that is what steers the model
    towards the right shape in the first place."""

    tool = build_ask_user_toolset().tools["ask_user_question"]
    questions = tool.function_schema.json_schema["properties"]["questions"]

    assert questions["type"] == "array"
    assert "$ref" in questions["items"]
