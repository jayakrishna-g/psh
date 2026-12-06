"""The plugins that ship with the runtime."""

from __future__ import annotations

from local_runtime.plugins.api import CairnlyPlugin

# The built-ins that join the agent before artifacts; the rest join after
# them. Where a capability joins is where it sits in the agent's prompt.
BEFORE_ARTIFACTS = ("time", "todo", "web", "memory", "plan")


def builtin_plugins() -> list[CairnlyPlugin]:
    """In the order their capabilities join the agent within their group."""
    # Imported here: a built-in imports the plugin API this package exports.
    from local_runtime.harness.capabilities.inline_html.plugin import InlineHtmlPlugin
    from local_runtime.harness.capabilities.memory.plugin import MemoryPlugin
    from local_runtime.harness.capabilities.personalization.plugin import PersonalizationPlugin
    from local_runtime.harness.capabilities.plan.plugin import PlanPlugin
    from local_runtime.harness.capabilities.time.plugin import TimePlugin
    from local_runtime.harness.capabilities.todo.plugin import TodoPlugin
    from local_runtime.harness.capabilities.transcript.plugin import TranscriptPlugin
    from local_runtime.harness.capabilities.web.plugin import WebPlugin

    return [
        TimePlugin(),
        TodoPlugin(),
        WebPlugin(),
        MemoryPlugin(),
        PlanPlugin(),
        InlineHtmlPlugin(),
        TranscriptPlugin(),
        PersonalizationPlugin(),
    ]
