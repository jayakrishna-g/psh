from __future__ import annotations

from local_runtime.chat.stream.events import (
    Committed,
    Done,
    Error,
    PromptCommitted,
    TextDelta,
    TurnEvent,
    from_wire,
)

# Every wire "type" the turn currently produces.
WIRE_SAMPLES: list[dict] = [
    {"type": "text_delta", "text": "hi"},
    {"type": "reasoning_delta", "text": "hmm"},
    {"type": "tool_call", "call_id": "c1", "name": "fs", "arguments": "{}"},
    {"type": "tool_call_args_delta", "call_id": "c1", "name": "fs", "arguments": "{"},
    {"type": "tool_result", "call_id": "c1", "name": "fs", "output": "ok"},
    {"type": "usage", "input_tokens": 1, "output_tokens": 2, "total_tokens": 3},
    {
        "type": "status",
        "status": "llm_retrying",
        "message": "Model temporarily unavailable — retrying 1/4…",
        "retry_attempt": 1,
        "max_retries": 4,
        "wait_seconds": 0.5,
    },
    {"type": "context_usage", "context_tokens_estimate": 5, "source": "x"},
    {"type": "compaction_started", "compaction_id": "k", "reason": "r", "message": "m"},
    {"type": "compaction", "summary": "s", "tokens_summarized": 4},
    {"type": "compaction_finished", "compaction_id": "k", "reason": "r", "status": "ok"},
    {"type": "plan_saved", "plan": {"x": 1}},
    {"type": "sub_agent_event", "event": "started"},
    {"type": "elicitation_request", "request_id": "e1", "message": "?"},
    {"type": "approval_request", "request_id": "a1", "tool_calls": []},
    {"type": "prompt_committed", "user_message_id": "user-1"},
    {"type": "committed_message", "mode": "append", "message": {"id": "m1"}},
    {"type": "error", "error": "boom"},
    {"type": "done"},
    {"type": "some_future_type", "blob": 1},  # unmodelled -> Raw, still round-trips
]


def test_each_wire_dict_type_round_trips() -> None:
    for sample in WIRE_SAMPLES:
        event = from_wire(sample)
        assert isinstance(event, TurnEvent)
        assert event.to_wire() == sample  # lossless
        assert event.type == sample["type"]


def test_text_delta_typed_accessor() -> None:
    event = from_wire({"type": "text_delta", "text": "abc"})
    assert isinstance(event, TextDelta)
    assert event.text == "abc"


def test_committed_is_distinct_from_and_precedes_done() -> None:
    committed = from_wire({"type": "committed_message", "message": {}})
    done = from_wire({"type": "done"})
    assert isinstance(committed, Committed)
    assert isinstance(done, Done)
    assert not isinstance(committed, Done)


def test_prompt_commit_is_a_distinct_typed_acceptance_boundary() -> None:
    event = from_wire({"type": "prompt_committed", "user_message_id": "user-1"})
    assert isinstance(event, PromptCommitted)


def test_error_is_typed() -> None:
    assert isinstance(from_wire({"type": "error", "error": "x"}), Error)
