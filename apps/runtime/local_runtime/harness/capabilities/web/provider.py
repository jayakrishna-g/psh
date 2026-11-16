"""Web capability provider wiring."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from local_runtime.harness.auto_review.injection import wrap_with_injection_probe
from local_runtime.harness.capabilities.registry import harness_capability
from local_runtime.harness.capabilities.web.capability import RuntimeWebFetchCapability
from pydantic_ai import Tool
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.web_search import WebSearch as _WebSearch
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset


@dataclass(frozen=True)
class WebCapabilityContext:
    """Configuration for runtime web capabilities."""

    allowed_domains: list[str] | None = None
    blocked_domains: list[str] | None = None


@dataclass(init=False)
class WebSearch(_WebSearch[Any]):
    """pydantic-ai's WebSearch, whose local fallback gets the injection probe:
    its results are web text like web_fetch's. Same name, so callers that
    pick it out by class name still find it."""

    def _resolve_local_strategy(self, name: str | bool) -> Tool[Any] | AbstractToolset[Any]:
        local = super()._resolve_local_strategy(name)
        toolset = local if isinstance(local, AbstractToolset) else FunctionToolset([local], id="web_search")
        return wrap_with_injection_probe(toolset)


@harness_capability("web")
def build_web_capabilities(
    ctx: WebCapabilityContext,
) -> Sequence[AbstractCapability[Any]]:
    return [
        RuntimeWebFetchCapability(
            allowed_domains=ctx.allowed_domains,
            blocked_domains=ctx.blocked_domains,
        ),
        # The local fallback when the model has no native search; explicit
        # because pydantic-ai v2 stops picking DuckDuckGo on its own.
        WebSearch(local="duckduckgo"),
    ]
