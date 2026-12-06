"""Plugins: pip packages and pydantic-ai capabilities added to the runtime.

See ``docs/flows/plugins.md``.
"""

from local_runtime.plugins.api import AgentInfo, PluginContext, PshPlugin

__all__ = ["AgentInfo", "PluginContext", "PshPlugin"]
