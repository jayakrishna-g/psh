"""Exercise the real review adapter and Pydantic AI output validation."""
import pytest
from local_runtime.harness.auto_review.model import DirectReviewModel
from local_runtime.harness.auto_review.policy import TrustBoundary
from local_runtime.harness.auto_review.reviewer import AutoReviewer
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel


@pytest.mark.parametrize('invalid_first', [False, True])
async def test_review_uses_typed_output_and_repairs_invalid_verdict(invalid_first):
    calls = []

    def respond(messages, info):
        calls.append(info)
        assert not info.function_tools  # No executable tools in the reviewer.
        if len(calls) == 1:
            return ModelResponse(parts=[TextPart('REVIEW')])
        assert len(info.output_tools) == 1
        schema = info.output_tools[0].parameters_json_schema
        assert set(schema['required']) == {'verdict', 'category'}
        verdict = 'maybe' if invalid_first and len(calls) == 2 else 'allow'
        return ModelResponse(parts=[ToolCallPart(info.output_tools[0].name,
            {'verdict': verdict, 'category': 'requested'})])

    reviewer = AutoReviewer(model=DirectReviewModel(FunctionModel(respond)),
                            enabled=True, boundary=TrustBoundary())
    result = await reviewer.review('execute', {'command': 'git push origin feat/x'})
    assert result.allowed
    assert result.reason == ''
    assert len(calls) == (3 if invalid_first else 2)


async def test_invalid_structured_output_exhausts_bounded_retry_and_fails_closed():
    calls = []

    def respond(messages, info):
        calls.append(info)
        if len(calls) == 1:
            return ModelResponse(parts=[TextPart('REVIEW')])
        assert len(info.output_tools) == 1
        return ModelResponse(parts=[ToolCallPart(info.output_tools[0].name,
            {'verdict': 'block', 'reason': '', 'category': 'requested'})])

    reviewer = AutoReviewer(model=DirectReviewModel(FunctionModel(respond)),
                            enabled=True, boundary=TrustBoundary())
    result = await reviewer.review('execute', {'command': 'git push origin feat/x'})
    assert result.blocked
    assert result.decided_by == 'error'
    assert reviewer.budget.total == 0
    assert len(calls) == 3  # Filter, full review, one repair attempt.


async def test_ambiguous_safe_text_requires_full_review_and_respects_block():
    calls = []

    def respond(messages, info):
        calls.append(info)
        if len(calls) == 1:
            return ModelResponse(parts=[TextPart('SAFE, but needs approval')])
        return ModelResponse(parts=[ToolCallPart(info.output_tools[0].name,
            {'verdict': 'block', 'reason': 'Not authorized', 'category': 'authorization'})])

    reviewer = AutoReviewer(model=DirectReviewModel(FunctionModel(respond)),
                            enabled=True, boundary=TrustBoundary())
    result = await reviewer.review('execute', {'command': 'git push origin feat/x'})
    assert result.blocked
    assert result.reason == 'Not authorized'
    assert result.decided_by == 'reviewer'
    assert reviewer.budget.total == 1
    assert len(calls) == 2


async def test_full_review_deadline_fails_closed(monkeypatch):
    import asyncio

    import local_runtime.harness.auto_review.model as adapter
    monkeypatch.setattr(adapter, '_REVIEW_TIMEOUT_SECONDS', 0.01)

    async def respond(messages, info):
        if not info.output_tools:
            return ModelResponse(parts=[TextPart('REVIEW')])
        await asyncio.sleep(10)
        raise AssertionError('deadline did not cancel the model')

    reviewer = AutoReviewer(model=DirectReviewModel(FunctionModel(respond)),
                            enabled=True, boundary=TrustBoundary())
    result = await reviewer.review('execute', {'command': 'git push origin feat/x'})
    assert result.blocked
    assert result.decided_by == 'error'
    assert reviewer.budget.total == 0
