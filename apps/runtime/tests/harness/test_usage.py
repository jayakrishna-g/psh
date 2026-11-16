from types import SimpleNamespace

import pytest
from local_runtime.harness.usage import usage_payload_from_obj
from pydantic_ai.usage import RequestUsage, RunUsage


@pytest.mark.parametrize("usage", [
    RequestUsage(input_tokens=1000, output_tokens=20, cache_read_tokens=600, cache_write_tokens=100),
    RunUsage(input_tokens=1000, output_tokens=20, cache_read_tokens=600, cache_write_tokens=100),
    {"input_tokens": 1000, "output_tokens": 20, "cache_read_tokens": 600, "cache_write_tokens": 100},
])
def test_runtime_usage_preserves_cache_subsets_without_inflating_totals(usage):
    assert usage_payload_from_obj(usage) == {
        "input_tokens": 1000, "output_tokens": 20, "total_tokens": 1020,
        "cache_read_tokens": 600, "cache_write_tokens": 100,
    }


@pytest.mark.parametrize("usage", [
    {"request_tokens": 10, "response_tokens": 5},
    SimpleNamespace(prompt_tokens=10, completion_tokens=5),
])
def test_legacy_usage_defaults_cache_counts_to_zero(usage):
    assert usage_payload_from_obj(usage) == {
        "input_tokens": 10, "output_tokens": 5, "total_tokens": 15,
        "cache_read_tokens": 0, "cache_write_tokens": 0,
    }
