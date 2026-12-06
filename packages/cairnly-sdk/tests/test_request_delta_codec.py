"""Prefix deltas must rebuild the exact bytes the client would have sent."""

import copy
import json

import pytest

from cairnly_sdk.request_delta import (
    DeltaError,
    apply_delta,
    canonical_json,
    describe_body,
    encode_delta,
    parse_envelope,
    plan_delta,
)


def body(value):
    return canonical_json(value)


def transcript(steps, *, system="You are Cairnly. 你好 🌍", metadata="turn-1"):
    messages = [{"role": "system", "content": system}]
    for step in range(steps):
        messages.append({"role": "user", "content": f"step {step} " + "数据 x" * 200})
        messages.append(
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": f"call_{step}",
                        "type": "function",
                        "function": {"name": "read_file", "arguments": json.dumps({"path": f"/a/{step}"})},
                    }
                ],
            }
        )
        messages.append({"role": "tool", "tool_call_id": f"call_{step}", "content": "line\n" * 300})
    return {
        "model": "cairnly-coding",
        "messages": messages,
        "stream": True,
        "stream_options": {"include_usage": True},
        "tools": [{"type": "function", "function": {"name": "read_file", "parameters": {"type": "object"}}}],
        "metadata": {"trace_id": metadata, "app_source": "cairnly-desktop"},
    }


def roundtrip(base_value, value):
    base_body, full_body = body(base_value), body(value)
    base_shape, _ = describe_body(base_body)
    shape, parsed = describe_body(full_body)
    envelope = encode_delta(parsed, shape, base_shape)
    digest, parsed_envelope = parse_envelope(envelope)
    assert digest == base_shape.sha256
    assert apply_delta(base_body, parsed_envelope) == full_body
    return json.loads(envelope), envelope


def test_next_step_sends_only_new_messages_and_no_unchanged_fields():
    base, current = transcript(4), transcript(5)
    envelope, encoded = roundtrip(base, current)
    assert envelope["cairnly_delta"]["keep"] == [0, len(base["messages"])]
    assert envelope["cairnly_delta"]["messages"] == current["messages"][len(base["messages"]) :]
    assert set(envelope) == {"cairnly_delta"}
    assert len(encoded) * 4 < len(body(current))


def test_new_turn_resends_only_changed_metadata():
    envelope, _ = roundtrip(transcript(4), transcript(5, metadata="turn-2"))
    assert envelope["metadata"]["trace_id"] == "turn-2"
    assert "tools" not in envelope


def test_system_prompt_change_replaces_only_the_system_message():
    base, current = transcript(4), transcript(5, system="Updated instructions")
    envelope, _ = roundtrip(base, current)
    assert envelope["cairnly_delta"]["keep"] == [1, len(base["messages"])]
    assert envelope["cairnly_delta"]["messages"][0] == {"role": "system", "content": "Updated instructions"}
    assert len(envelope["cairnly_delta"]["messages"]) == 1 + len(current["messages"]) - len(base["messages"])


def test_history_rewrite_keeps_only_the_common_prefix():
    # Compaction or a thinking/image strip rewrites earlier messages.
    base = transcript(6)
    current = transcript(6)
    current["messages"][4] = {"role": "user", "content": "Summary of earlier conversation"}
    del current["messages"][5:9]
    envelope, _ = roundtrip(base, current)
    assert envelope["cairnly_delta"]["keep"] == [0, 4]


def test_shorter_body_than_base_rebuilds():
    envelope, _ = roundtrip(transcript(6), transcript(3))
    assert envelope["cairnly_delta"]["messages"] == []


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.update(tools=[]),
        lambda value: value.pop("stream_options"),
        lambda value: value.update(temperature=0.25),
        # A field moving changes the key order, which the hash covers.
        lambda value: value.update(model=value.pop("model")),
        lambda value: value.update(messages=[]),
    ],
)
def test_top_level_changes_rebuild_exactly(change):
    current = copy.deepcopy(transcript(5))
    change(current)
    roundtrip(transcript(4), current)


def test_identical_body_needs_no_messages():
    envelope, _ = roundtrip(transcript(4), transcript(4))
    assert envelope["cairnly_delta"]["messages"] == []


@pytest.mark.parametrize(
    "raw",
    [
        b"[]",
        b"not json",
        b'{"messages": {}}',
        json.dumps({"model": "m", "messages": []}).encode(),  # default separators
        json.dumps({"messages": [{"content": "é"}]}, separators=(",", ":")).encode(),  # ASCII escapes
        b'{"messages":[],"messages":[]}',
        body({"messages": [], "cairnly_delta": 1}),
    ],
)
def test_bodies_that_cannot_rebuild_byte_for_byte_are_not_deltas(raw):
    assert describe_body(raw) is None


def test_plan_prefers_the_longer_reuse():
    base_shape, _ = describe_body(body(transcript(4)))
    shape, _ = describe_body(body(transcript(5)))
    keep, saved = plan_delta(shape, base_shape)
    assert keep == (0, 13)
    assert saved > base_shape.size * 0.9


def valid_envelope():
    _, encoded = roundtrip(transcript(2), transcript(3))
    return json.loads(encoded)


@pytest.mark.parametrize(
    "mutate",
    [
        lambda e: e.pop("cairnly_delta"),
        lambda e: e["cairnly_delta"].update(base="nothex"),
        lambda e: e["cairnly_delta"].update(sha256="0" * 63),
        lambda e: e["cairnly_delta"].update(keep=[2, 1]),
        lambda e: e["cairnly_delta"].update(keep=[0, True]),
        lambda e: e["cairnly_delta"].update(keep=[5, 6]),
        lambda e: e["cairnly_delta"].update(keys=["model"]),
        lambda e: e["cairnly_delta"].update(keys=["messages", "messages"]),
        lambda e: e["cairnly_delta"].update(keys=["messages", "cairnly_delta"]),
        lambda e: e["cairnly_delta"].update(extra=1),
        lambda e: e["cairnly_delta"].update(messages={}),
        lambda e: e.update(messages=[]),
        lambda e: e.update(unlisted=1),
    ],
)
def test_malformed_envelopes_are_rejected(mutate):
    envelope = valid_envelope()
    mutate(envelope)
    with pytest.raises(DeltaError):
        parse_envelope(json.dumps(envelope).encode())


@pytest.mark.parametrize(
    "mutate,base",
    [
        (lambda e: e["cairnly_delta"]["messages"].append({"role": "user", "content": "tampered"}), transcript(2)),
        (lambda e: e["cairnly_delta"].update(keep=[0, 99]), transcript(2)),
        (lambda e: None, transcript(1)),  # a different base with the same shape
        (lambda e: e["cairnly_delta"]["keys"].append("absent"), transcript(2)),
    ],
)
def test_rebuilds_that_do_not_match_are_rejected(mutate, base):
    envelope = valid_envelope()
    mutate(envelope)
    _, parsed = parse_envelope(json.dumps(envelope).encode())
    with pytest.raises(DeltaError):
        apply_delta(body(base), parsed)
