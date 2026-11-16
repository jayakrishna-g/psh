"""Serialize model messages for storage, without the per-request system prompt.

pydantic-ai sets ``ModelRequest.instructions`` anew from the agent on every
step (``_agent_graph.ModelRequestNode``) and sends only that; the copy kept on
a request already in the history is never read back (models consult history
instructions only when the run supplies none). Saved with every request, the
~60 KB prompt was 53-80% of a long chat's bytes and so of every later read,
hash and checkpoint write. Chats saved before this keep theirs; loading is
unchanged.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from pydantic_ai.messages import ModelMessage, ModelMessagesTypeAdapter


def dump_messages(messages: Sequence[ModelMessage]) -> list[dict[str, Any]]:
    """JSON-safe dicts for ``messages``, requests saved with ``instructions`` unset."""
    dumped = ModelMessagesTypeAdapter.dump_python(list(messages), mode="json")
    for message in dumped:
        if message.get("kind") == "request":
            message["instructions"] = None
    return dumped
