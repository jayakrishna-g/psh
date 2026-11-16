"""Shared ChatAgent runtime constants."""

from pydantic_ai.usage import UsageLimits

AGENT_RETRY_LIMIT = 3
AGENT_OUTPUT_RETRY_LIMIT = 3
LONG_RUNNING_USAGE_LIMITS = UsageLimits(
    request_limit=None,
    tool_calls_limit=None,
)
