from cairnly_sdk.client.ws_protocol import UsageMessage


def test_usage_message_round_trips_cache_counts_as_input_subsets():
    payload = {"type": "usage", "input_tokens": 1000, "output_tokens": 20,
               "total_tokens": 1020, "cache_read_tokens": 600, "cache_write_tokens": 100}
    assert UsageMessage.model_validate(payload).model_dump(exclude_none=True) == payload


def test_usage_message_accepts_older_runtimes_without_cache_counts():
    message = UsageMessage.model_validate({"type": "usage", "input_tokens": 1000, "total_tokens": 1000})
    assert message.cache_read_tokens is None
    assert message.cache_write_tokens is None
    assert message.total_tokens == 1000
