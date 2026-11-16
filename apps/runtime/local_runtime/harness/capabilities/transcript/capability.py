"""Read-only search of the chat's own saved transcript.

Compaction replaces earlier turns with a summary, but the turns stay saved.
These tools let the model recover an exact detail from them without file
access to the runtime data the segments sit in, and without pulling a whole
tool result into context.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

from local_runtime.harness.capabilities.transcript.search import (
    DEFAULT_READ_CHARS,
    MAX_READ_CHARS,
    MAX_RESULTS,
    Scope,
    TranscriptQueryError,
    read,
    search,
)
from local_runtime.harness.capabilities.transcript.work import TranscriptTimeLimit, run_retrieval
from local_runtime.harness.deps import HarnessDeps
from pydantic import Field
from pydantic_ai import ModelRetry
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.tools import Tool
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset

TRANSCRIPT_SERVER_ID = "transcript"
SEARCH_TRANSCRIPT_TOOL_NAME = "search_transcript"
READ_TRANSCRIPT_TOOL_NAME = "read_transcript"

TRANSCRIPT_INSTRUCTIONS = """## Conversation transcript

This whole conversation is saved, including turns a compaction summary
replaced. To recover an earlier detail exactly, use `search_transcript`, then
`read_transcript` for more around a match.
"""

_SEARCH_DESCRIPTION = f"""\
Search this conversation's saved transcript, including turns a compaction summary replaced:
user messages, your replies, compaction summaries, and tool calls with their results, such as
command output, errors and fetched pages. Results of reading files, skills, memory or todos are
not kept; read the source again instead.
Search with distinctive keywords (names, identifiers, error words, numbers you remember), not
a full question. Case-insensitive. Messages holding the exact query come first, then the most
relevant ones holding any of its words; the conversation ranks above tool output.
- scope="conversation": only user messages, your replies and compaction summaries.
- regex=true: match a regular expression instead, listing every match newest first.
Returns up to `limit` results (at most {MAX_RESULTS}), each with a ref, when it was written,
its source, and a short snippet; pass a ref to read_transcript to see more. Messages of the
turn in progress are saved when it ends. If a work limit is reached, results say what was
not searched; a partial search never reports an unqualified no-match. Then try
scope="conversation", simpler keywords, or a known ref."""

_READ_DESCRIPTION = f"""\
Read part of one transcript message from a ref that search_transcript or read_transcript
returned (segment:line:part:offset). Returns up to `chars` characters from that offset
(default {DEFAULT_READ_CHARS}, at most {MAX_READ_CHARS}) and refs for the text before and
after, so a long tool result is read a page at a time rather than whole."""


@dataclass
class TranscriptCapability(AbstractCapability[HarnessDeps]):
    """``search_transcript`` and ``read_transcript`` over this chat's segments.

    ``segments`` lists the chat's segment files, oldest first, when a tool
    runs, so segments a compaction adds mid-chat are searched too. The tools
    read only those files.
    """

    segments: Callable[[], Awaitable[list[Path]]]

    def get_instructions(self) -> str:
        return TRANSCRIPT_INSTRUCTIONS

    def get_toolset(self) -> AbstractToolset[Any] | None:
        segments = self.segments

        async def search_transcript(
            query: Annotated[str, Field(min_length=1)],
            scope: Scope = "all",
            regex: bool = False,
            limit: Annotated[int, Field(ge=1, le=MAX_RESULTS)] = 20,
        ) -> str:
            paths = await segments()
            try:
                return await run_retrieval(
                    search, paths, query, regex=regex, scope=scope, limit=limit
                )
            except TranscriptTimeLimit as error:
                # Not the model's mistake to correct: a ModelRetry would spend
                # the tool's retry budget on a long transcript.
                return str(error)
            except TranscriptQueryError as error:
                raise ModelRetry(str(error)) from error

        async def read_transcript(
            ref: Annotated[str, Field(min_length=1)],
            chars: Annotated[int, Field(ge=200, le=MAX_READ_CHARS)] = DEFAULT_READ_CHARS,
        ) -> str:
            paths = await segments()
            try:
                return await run_retrieval(read, paths, ref, chars=chars)
            except TranscriptTimeLimit as error:
                return str(error)
            except TranscriptQueryError as error:
                raise ModelRetry(str(error)) from error

        return FunctionToolset[Any](
            [
                Tool[Any](search_transcript, name=SEARCH_TRANSCRIPT_TOOL_NAME, description=_SEARCH_DESCRIPTION),
                Tool[Any](read_transcript, name=READ_TRANSCRIPT_TOOL_NAME, description=_READ_DESCRIPTION),
            ],
            id=TRANSCRIPT_SERVER_ID,
        )
