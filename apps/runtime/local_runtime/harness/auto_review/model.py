"""Isolated reviewer calls: plain fast filter and validated structured verdict.

The full reviewer has no executable tools, capabilities, or shared history.
Its only output tool carries the verdict schema and performs no action.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.auto_review.verdict import ReviewVerdict
from pydantic_ai import Agent, ToolOutput, direct
from pydantic_ai.messages import ModelRequest, SystemPromptPart, UserPromptPart
from pydantic_ai.settings import ModelSettings

logger = logging.getLogger(__name__)

__all__ = ["DirectReviewModel"]

# The reviewer is on the critical path of every boundary-hitting tool call, so
# a hung provider must not hang the user's run. On timeout the reviewer's
# except-branch blocks, which is the strict direction.
_REVIEW_TIMEOUT_SECONDS = 20.0


@dataclass
class DirectReviewModel:
    """Adapt a pydantic-ai model to the reviewer's one-method protocol."""

    model: Any

    async def complete(
        self, system: str, user: str, *, max_tokens: int,
        output_type: type[ReviewVerdict] | None = None,
    ) -> str | ReviewVerdict:
        if output_type is not None:
            agent = Agent(
                self.model,
                system_prompt=system,
                output_type=ToolOutput(output_type, name="review_verdict"),
                retries=1,
                model_settings=ModelSettings(
                    max_tokens=max_tokens, temperature=0.0, timeout=_REVIEW_TIMEOUT_SECONDS,
                ),
            )
            # Bound the whole validation loop, not only individual requests.
            async with asyncio.timeout(_REVIEW_TIMEOUT_SECONDS):
                result = await agent.run(user)
            return result.output

        response = await direct.model_request(
            self.model,
            [
                ModelRequest(
                    parts=[
                        SystemPromptPart(content=system),
                        UserPromptPart(content=user),
                    ]
                )
            ],
            model_settings=ModelSettings(
                max_tokens=max_tokens,
                # A review is a judgement, not a draft. Determinism also means
                # the same action gets the same answer twice in one session.
                temperature=0.0,
                timeout=_REVIEW_TIMEOUT_SECONDS,
            ),
        )
        return response.text or ""
