"""Plugins: pip packages and pydantic-ai capabilities added to the runtime.

See ``docs/flows/plugins.md``.
"""

from local_runtime.plugins.api import AgentInfo, PluginContext, CairnlyPlugin

__all__ = ["AgentInfo", "PluginContext", "CairnlyPlugin"]
