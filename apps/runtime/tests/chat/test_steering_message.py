"""How a steered message reaches the model."""

from types import SimpleNamespace

import pytest
from local_runtime.chat.steering import steering_message
from pydantic_ai.messages import UserPromptPart


@pytest.mark.parametrize(
    ("source", "prompt", "wording"),
    [
        ("user", "Also cover the tests", "The next message is from the user"),
        ("system", "<runtime_context kind=\"task_notification\"/>", "The next message is a task update"),
    ],
)
def test_the_model_reads_how_a_message_arrived_before_the_message(source, prompt, wording):
    row = SimpleNamespace(
        id="steer_1", chat_id="chat", created_at="2026-10-15T00:00:00Z",
        payload={
            "steering_source": source, "prompt": prompt,
            **({"runtime_event": {"summary": "Task finished", "audience": "model"}} if source == "system" else {}),
        },
    )

    context, message = steering_message(row).parts

    assert isinstance(context, UserPromptPart) and isinstance(message, UserPromptPart)
    assert context.content.startswith('<runtime_context kind="steering" version="1">')
    assert wording in context.content
    assert message.content == prompt
