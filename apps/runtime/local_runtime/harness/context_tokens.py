"""Runtime-aware context token estimates.

The upstream approximate counter stringifies tool return values. That works for
text, but binary screenshots become their full bytes/base64 representation and
can make a single image look larger than the whole context window.

Text is weighted by what it is made of rather than a flat four characters a
token: code, JSON and logs (digits, punctuation) and CJK text tokenize several
times denser than English prose. Measured against a provider's own counts
(deepseek-v4.1-flash, 2026-10-25): Chinese 0.95 tokens a
character and JSON 2.6 characters a token, where chars/4 had counted Chinese
3.5x and JSON 1.5x low.

A request also carries the instructions and tool definitions, which no
message shows (``measure_request_overhead``), and every estimate stays an
estimate: ``ContextTokenLedger`` keeps what the provider reported for the last
request and corrects the next estimates with it.
"""

from __future__ import annotations

import json
import math
import string
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from local_runtime.mcp.tool_names import MCP_TOOL_NAME_PREFIX, SERVER_SEPARATOR, server_namespace
from pydantic_ai.messages import (
    AudioUrl,
    BinaryContent,
    DocumentUrl,
    ImageUrl,
    ModelMessage,
    ModelRequest,
    ModelResponse,
    RetryPromptPart,
    SystemPromptPart,
    TextPart,
    ThinkingPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
    VideoUrl,
)
from pydantic_ai.models import ModelRequestParameters

# ASCII letters and whitespace: ordinary words, about four characters a token.
_WORD_CHARS_PER_TOKEN = 4.0
# ASCII digits and punctuation, the bulk of code, JSON, paths and logs.
_SYMBOL_CHARS_PER_TOKEN = 1.7
# Every other character (CJK, accents, arrows, emoji) counts as a token.
_DROP_WORD_CHARS = str.maketrans("", "", string.ascii_letters + string.whitespace)

# Deliberately conservative but bounded. The provider handles real multimodal
# accounting; this counter only decides when our own history compaction should
# run.
_IMAGE_TOKEN_ESTIMATE = 2_000
_AUDIO_TOKEN_ESTIMATE = 4_000
_VIDEO_TOKEN_ESTIMATE = 8_000
_DOCUMENT_TOKEN_ESTIMATE = 2_000
_BINARY_TOKEN_ESTIMATE = 2_000

#: Room for the conversation that compaction keeps above what every request
#: carries anyway. A trigger below that would compact again on every request,
#: since a summary cannot shrink the instructions or the tools.
MIN_CONVERSATION_TOKENS = 16_000

# How far one provider count may move the estimate. Outside this the count is
# more likely a provider quirk (cached tokens left out, a proxy's own count)
# than our tokenizer being that far off.
_CALIBRATION_BOUNDS = (0.5, 4.0)


def estimate_text_tokens(text: str) -> int:
    """Tokens a model's tokenizer is likely to make of ``text``."""
    return math.ceil(_text_tokens(text))


def _text_tokens(text: str) -> float:
    if not text:
        return 0.0
    if text.isascii():
        ascii_text, other = text, 0
    else:
        ascii_text = text.encode("ascii", "ignore").decode("ascii")
        other = len(text) - len(ascii_text)
    symbols = len(ascii_text.translate(_DROP_WORD_CHARS))
    words = len(ascii_text) - symbols
    return words / _WORD_CHARS_PER_TOKEN + symbols / _SYMBOL_CHARS_PER_TOKEN + other


def count_runtime_context_tokens(messages: Sequence[ModelMessage]) -> int:
    """Approximate active context without charging binary bytes as text."""

    text_tokens = 0.0
    total_file_tokens = 0

    for msg in messages:
        if isinstance(msg, ModelRequest):
            tokens, file_tokens = _count_request(msg)
            text_tokens += tokens
            total_file_tokens += file_tokens
        elif isinstance(msg, ModelResponse):
            text_tokens += _count_response(msg)

    return math.ceil(text_tokens) + total_file_tokens


#: Sources with their own row in the context breakdown. The capability or
#: toolset behind each takes this id, so its instructions arrive as
#: ``capability:<id>`` or ``toolset:<id>`` and its tools carry the id.
MEMORY_SOURCE_ID = "memory"
SKILLS_SOURCE_ID = "skills"
# Each runtime-owned MCP server: ``mcp_<server>`` (``mcp_source_id``).
_MCP_SOURCE_PREFIX = "mcp_"


def mcp_source_id(server_id: str) -> str:
    """The capability id of the runtime-owned MCP server ``server_id``."""
    return f"{_MCP_SOURCE_PREFIX}{server_namespace(server_id)}"


@dataclass(frozen=True)
class McpServerTools:
    server: str
    tools: int
    tokens: int


@dataclass(frozen=True)
class RequestOverhead:
    """What a request carries besides its messages, by where it comes from.

    The instructions and the tool definitions go to the model with every
    request, and on a full agent they outweigh a short conversation (35.6K
    provider tokens on the desktop agent, 2026-10-25). Estimated tokens, before
    calibration.
    """

    system_prompt: int = 0
    memory: int = 0
    skills: int = 0
    mcp_instructions: int = 0
    system_tools: int = 0
    system_tool_count: int = 0
    mcp_servers: tuple[McpServerTools, ...] = ()

    @property
    def mcp_tools(self) -> int:
        return sum(server.tokens for server in self.mcp_servers)

    @property
    def total(self) -> int:
        return (
            self.system_prompt
            + self.memory
            + self.skills
            + self.mcp_instructions
            + self.system_tools
            + self.mcp_tools
        )


def measure_request_overhead(parameters: ModelRequestParameters | None) -> RequestOverhead:
    """The instructions and tool definitions ``parameters`` will send, by source."""
    if parameters is None:
        return RequestOverhead()
    instructions: dict[str, float] = {}
    for part in parameters.instruction_parts or ():
        category = _instruction_category(part.id)
        instructions[category] = instructions.get(category, 0.0) + _text_tokens(part.content or "")
    system_tools = 0.0
    system_tool_count = 0
    servers: dict[str, list[float]] = {}
    for tool in [*(parameters.function_tools or ()), *(parameters.output_tools or ())]:
        tokens = _text_tokens(
            json.dumps(
                {
                    "name": tool.name,
                    "description": tool.description or "",
                    "parameters": tool.parameters_json_schema,
                },
                ensure_ascii=False,
            )
        )
        server = _mcp_server(tool.name, tool.capability_id)
        if server is None:
            system_tools += tokens
            system_tool_count += 1
        else:
            servers.setdefault(server, []).append(tokens)
    return RequestOverhead(
        system_prompt=math.ceil(instructions.get("system_prompt", 0.0)),
        memory=math.ceil(instructions.get("memory", 0.0)),
        skills=math.ceil(instructions.get("skills", 0.0)),
        mcp_instructions=math.ceil(instructions.get("mcp_instructions", 0.0)),
        system_tools=math.ceil(system_tools),
        system_tool_count=system_tool_count,
        mcp_servers=tuple(
            McpServerTools(server=name, tools=len(tokens), tokens=math.ceil(sum(tokens)))
            for name, tokens in sorted(servers.items())
        ),
    )


def _instruction_category(part_id: Any) -> str:
    source = str(part_id or "")
    if source.startswith(f"capability:{MEMORY_SOURCE_ID}"):
        return "memory"
    if source.startswith(f"toolset:{SKILLS_SOURCE_ID}"):
        return "skills"
    # A runtime-owned MCP server's guidance, or the instructions an mcp.json
    # server sends: the toolsets that carry instructions are MCP servers.
    if source.startswith(f"capability:{_MCP_SOURCE_PREFIX}") or source.startswith("toolset:"):
        return "mcp_instructions"
    # The agent's own instructions and every capability's guidance.
    return "system_prompt"


def _mcp_server(tool_name: str, capability_id: str | None) -> str | None:
    # mcp.json servers' tools are named ``mcp__<server>__<tool>``.
    if tool_name.startswith(MCP_TOOL_NAME_PREFIX):
        server, _, _ = tool_name[len(MCP_TOOL_NAME_PREFIX) :].partition(SERVER_SEPARATOR)
        return server or None
    if capability_id and capability_id.startswith(_MCP_SOURCE_PREFIX):
        return capability_id[len(_MCP_SOURCE_PREFIX) :]
    return None


@dataclass
class ContextTokenLedger:
    """What a chat's requests really cost, carried from one estimate to the next.

    ``overhead_tokens`` is the instructions and tool definitions of the last
    request (``overhead`` has them by source). ``calibration`` is the
    provider's input token count for the last request divided by our estimate
    of that same request, so later estimates follow the model's own tokenizer
    (images, code, CJK) instead of ours. ``request_tokens`` and
    ``cached_tokens`` are the provider's input count for the last request and
    the part of it served from its prompt cache.
    """

    overhead_tokens: int = 0
    calibration: float = 1.0
    overhead: RequestOverhead | None = None
    request_tokens: int | None = None
    cached_tokens: int | None = None

    def record_overhead(self, overhead: RequestOverhead) -> None:
        self.overhead = overhead
        self.overhead_tokens = overhead.total

    def scale(self, tokens: int) -> int:
        """``tokens`` of estimated text, corrected to what the provider would count."""
        return round(tokens * self.calibration)

    def total(self, message_tokens: int) -> int:
        """A request carrying messages of ``message_tokens``, as the provider would count it."""
        return self.scale(message_tokens + self.overhead_tokens)

    def record_usage(
        self, estimated: int | None, input_tokens: int | None, cached_tokens: int | None = None
    ) -> None:
        """The provider's counts for a request we had estimated at ``estimated``."""
        if not input_tokens or input_tokens <= 0:
            return
        self.request_tokens = input_tokens
        self.cached_tokens = min(input_tokens, max(0, cached_tokens or 0))
        self.calibrate(estimated, input_tokens)

    def calibrate(self, estimated: int | None, input_tokens: int | None) -> None:
        """Adopt the provider's count for a request we had estimated at ``estimated``."""
        if not estimated or not input_tokens or estimated <= 0 or input_tokens <= 0:
            return
        low, high = _CALIBRATION_BOUNDS
        self.calibration = min(high, max(low, input_tokens / estimated))

    def trigger_tokens(self, window: int | None, threshold: float) -> int | None:
        """Where compaction starts: ``threshold`` of ``window``, kept above the overhead.

        The floor is what every request carries plus room for a conversation
        (a quarter of a small window), so a low setting cannot make every
        request compact again. Never above the window itself.
        """
        if not window:
            return None
        floor = self.total(_conversation_room(window))
        return min(window, max(int(window * threshold), floor))

    def compaction_due(self, message_tokens: int, window: int | None, threshold: float) -> bool:
        """Whether a request carrying messages of ``message_tokens`` should compact.

        It has to reach the trigger, and its conversation has to be worth
        compacting: when the instructions and tools alone nearly fill the
        window, a summary cannot bring the request under the trigger, and
        compacting every request would only pay for summaries.
        """
        trigger = self.trigger_tokens(window, threshold)
        if trigger is None or not window:
            return False
        return (
            self.total(message_tokens) >= trigger
            and self.scale(message_tokens) >= _conversation_room(window)
        )

    def snapshot(self, window: int | None, threshold: float) -> dict[str, Any] | None:
        """What to keep with the chat: the overhead by source, the calibration
        and where compaction starts. ``None`` until a request was measured."""
        if self.overhead is None:
            return None
        overhead = self.overhead
        return {
            "calibration": self.calibration,
            "auto_compact_tokens": self.trigger_tokens(window, threshold),
            "request_tokens": self.request_tokens,
            "cached_tokens": self.cached_tokens,
            "system_prompt": overhead.system_prompt,
            "memory": overhead.memory,
            "skills": overhead.skills,
            "mcp_instructions": overhead.mcp_instructions,
            "system_tools": overhead.system_tools,
            "system_tool_count": overhead.system_tool_count,
            "mcp_servers": [
                {"server": server.server, "tools": server.tools, "tokens": server.tokens}
                for server in overhead.mcp_servers
            ],
        }

    def restore(self, snapshot: Any) -> None:
        """Take up a ``snapshot`` kept from an earlier run of this chat."""
        overhead = overhead_from_snapshot(snapshot)
        if overhead is None:
            return
        self.record_overhead(overhead)
        calibration = snapshot.get("calibration")
        if isinstance(calibration, int | float) and not isinstance(calibration, bool):
            low, high = _CALIBRATION_BOUNDS
            self.calibration = min(high, max(low, float(calibration)))
        request_tokens = _count_or_none(snapshot.get("request_tokens"))
        if request_tokens:
            self.request_tokens = request_tokens
            self.cached_tokens = min(request_tokens, _count_or_none(snapshot.get("cached_tokens")) or 0)


def _count_or_none(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def overhead_from_snapshot(snapshot: Any) -> RequestOverhead | None:
    """The overhead a ``ContextTokenLedger.snapshot`` recorded, if it is one."""
    if not isinstance(snapshot, Mapping):
        return None

    def count(value: Any) -> int:
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0

    servers = snapshot.get("mcp_servers")
    return RequestOverhead(
        system_prompt=count(snapshot.get("system_prompt")),
        memory=count(snapshot.get("memory")),
        skills=count(snapshot.get("skills")),
        mcp_instructions=count(snapshot.get("mcp_instructions")),
        system_tools=count(snapshot.get("system_tools")),
        system_tool_count=count(snapshot.get("system_tool_count")),
        mcp_servers=tuple(
            McpServerTools(
                server=str(server.get("server")),
                tools=count(server.get("tools")),
                tokens=count(server.get("tokens")),
            )
            for server in servers
            if isinstance(server, Mapping) and server.get("server")
        )
        if isinstance(servers, list)
        else (),
    )


def _conversation_room(window: int) -> int:
    return min(MIN_CONVERSATION_TOKENS, window // 4)


def _count_request(msg: ModelRequest) -> tuple[float, int]:
    text_tokens = 0.0
    total_file_tokens = 0

    for part in msg.parts:
        if isinstance(part, UserPromptPart):
            tokens, file_tokens = _count_user_content(part.content)
            text_tokens += tokens
            total_file_tokens += file_tokens
        elif isinstance(part, SystemPromptPart):
            text_tokens += _text_tokens(part.content)
        elif isinstance(part, ToolReturnPart):
            tokens, file_tokens = _count_tool_return(part)
            text_tokens += tokens
            total_file_tokens += file_tokens
        elif isinstance(part, RetryPromptPart):
            text_tokens += _text_tokens(part.model_response())

    return text_tokens, total_file_tokens


def _count_response(msg: ModelResponse) -> float:
    text_tokens = 0.0

    for part in msg.parts:
        if isinstance(part, TextPart):
            text_tokens += _text_tokens(part.content)
        elif isinstance(part, ThinkingPart):
            text_tokens += _text_tokens(part.content)
        elif isinstance(part, ToolCallPart):
            text_tokens += _text_tokens(part.tool_name)
            text_tokens += _text_tokens(str(part.args))

    return text_tokens


def _count_tool_return(part: ToolReturnPart) -> tuple[float, int]:
    text_tokens = _text_tokens(part.model_response_str())
    total_file_tokens = sum(_estimate_multimodal_tokens(item) for item in part.files)
    return text_tokens, total_file_tokens


def _count_user_content(content: Any) -> tuple[float, int]:
    if isinstance(content, str):
        return _text_tokens(content), 0

    if isinstance(content, Sequence) and not isinstance(content, (bytes, bytearray, str)):
        text_tokens = 0.0
        total_file_tokens = 0
        for item in content:
            tokens, file_tokens = _count_user_content_item(item)
            text_tokens += tokens
            total_file_tokens += file_tokens
        return text_tokens, total_file_tokens

    return _text_tokens(str(content)), 0


def _count_user_content_item(item: Any) -> tuple[float, int]:
    if isinstance(item, str):
        return _text_tokens(item), 0
    if _is_multimodal_content(item):
        return 0.0, _estimate_multimodal_tokens(item)
    if isinstance(item, Mapping):
        text = item.get("text")
        if isinstance(text, str):
            return _text_tokens(text), 0
    content = getattr(item, "content", None)
    if isinstance(content, str):
        return _text_tokens(content), 0
    return 0.0, 0


def _is_multimodal_content(item: Any) -> bool:
    return isinstance(
        item,
        (
            ImageUrl,
            AudioUrl,
            VideoUrl,
            DocumentUrl,
            BinaryContent,
        ),
    )


def _estimate_multimodal_tokens(item: Any) -> int:
    media_type = _media_type_for(item)
    if media_type.startswith("image/"):
        return _IMAGE_TOKEN_ESTIMATE
    if media_type.startswith("audio/"):
        return _AUDIO_TOKEN_ESTIMATE
    if media_type.startswith("video/"):
        return _VIDEO_TOKEN_ESTIMATE
    if media_type.startswith("application/") or media_type.startswith("text/"):
        return _DOCUMENT_TOKEN_ESTIMATE
    return _BINARY_TOKEN_ESTIMATE


def _media_type_for(item: Any) -> str:
    try:
        media_type = item.media_type
        if isinstance(media_type, str) and media_type:
            return media_type
    except Exception:
        pass
    return "application/octet-stream"
