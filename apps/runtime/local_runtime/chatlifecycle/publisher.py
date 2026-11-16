"""Typed publisher for chatlifecycle facts (per-chat scope).

The only public way to emit a ``ChatLifecycleTransition`` — built by the
machine's transition listener, published through the shared ``RuntimeEventApp``
(replaces the removed module-global ``chatlifecycle_bus``).
"""

from __future__ import annotations

from local_runtime.chatlifecycle.schema import ChatLifecycleTransition
from local_runtime.event_bus.publisher import DomainPublisher


class ChatLifecyclePublisher(DomainPublisher):
    def publish_transition(
        self, transition: ChatLifecycleTransition
    ) -> ChatLifecycleTransition:
        """Publish a pre-built transition (the listener owns its construction,
        carrying the per-chat ``chat_id``/``scope_key``)."""
        return self._emit(transition)
