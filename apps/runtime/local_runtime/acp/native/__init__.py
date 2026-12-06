"""External agents Cairnly speaks natively, in the agent's own protocol instead of ACP.

Each agent is a package here with a :class:`~local_runtime.acp.native.base.NativeAdapter`
(where the agent is, its chat agent, its settings, a readiness check), listed
in :data:`ADAPTERS`. The harness registry offers every listed adapter in
Settings › Agents (off until the user turns it on) and in the composer; the
chat agent shares everything but the protocol with ACP chats
(:class:`~local_runtime.acp.external.ExternalChatAgent`).

- :mod:`.codex`: Codex, through ``codex app-server`` (JSON-RPC).
- :mod:`.claude`: Claude, through the user's own Claude Code and the Agent SDK.
- :mod:`.qoder`: Qoder, through the user's own ``qodercli`` and Qoder's fork of
  that SDK (fetched on the user's machine).
- :mod:`.agent_sdk`: what Claude and Qoder share: the chat agent and the turn
  projection over the Agent SDK's messages.
- :mod:`.jsonrpc`: the JSON-RPC-over-stdio transport such protocols share.
"""

from __future__ import annotations

from local_runtime.acp.native.base import NativeAdapter, NativeLocation
from local_runtime.acp.native.claude.adapter import ClaudeAdapter
from local_runtime.acp.native.codex.adapter import CodexAdapter
from local_runtime.acp.native.qoder.adapter import QoderAdapter

# Every native adapter, by class; the registry makes one of each.
ADAPTERS: tuple[type[NativeAdapter], ...] = (CodexAdapter, ClaudeAdapter, QoderAdapter)

__all__ = ["ADAPTERS", "NativeAdapter", "NativeLocation"]
