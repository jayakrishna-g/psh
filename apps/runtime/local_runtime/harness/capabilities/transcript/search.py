"""Search a chat's saved transcript: its segments, read in order, as one text.

Each JSONL line is decoded into the readable text it holds (a user message, a
reply, a tool call's arguments, a tool result, a compaction summary), so a
search never matches JSON keys or escaping. Results are ranked like the memory
search (BM25), with messages holding the exact query first; a regular
expression lists every match, newest first. Tool calls and results, most of a
transcript's text, are searched too but weigh less, so the conversation ranks
above tool output for the same words; results that can be fetched again (a
file, a skill, the todo list) are never indexed. A match comes back as a short window, and a message is read a page at
a time, because one line can hold a whole tool result.
"""

from __future__ import annotations

import json
import re
from collections import deque
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Any, BinaryIO, Literal

import regex as bounded_regex
from local_runtime.harness.capabilities.transcript.work import (
    SearchWork,
    TranscriptQueryError,
    TranscriptTimeLimit,
)
from local_runtime.persistence.files.confined_read import ReadableFile
from local_runtime.text_search import bm25_rank, search_terms

SNIPPET_CHARS = 150
"""Characters shown on each side of a match."""

MAX_RESULTS = 50
MAX_QUERY_CHARS = 1_000
MAX_QUERY_TERMS = 32
MAX_REGEX_MATCHES = 10_000
REGEX_TIMEOUT_SECONDS = 0.1
MAX_SLOW_RECORDS = 3
MAX_REGEX_EXPANSION = 100_000
"""How large a regex may grow once its counted repeats are expanded. The
regex module expands a repeat's minimum count when compiling, so
``a{100000000}`` would allocate gigabytes before any match timeout applies."""
MAX_SOURCE_BYTES = 128 * 1024 * 1024
MAX_LINE_BYTES = 8 * 1024 * 1024
MAX_SEARCH_CHARS = 32 * 1024 * 1024
MAX_ENTRIES = 50_000
MAX_TEXT_DEPTH = 64
DEFAULT_READ_CHARS = 2_000
MAX_READ_CHARS = 8_000
_SKIP_CHUNK_BYTES = 1024 * 1024

_SEGMENT = re.compile(r"segment-(\d+)\.jsonl$")
_COUNTED_REPEAT = re.compile(r"\{\s*(\d*)\s*(?:,\s*\d*\s*)?\}")
# Inline flags _expanded_size cannot follow, scoped or not: in verbose mode
# whitespace and comments may split a repeat count, and version 1 nests sets
# that may hold parentheses. Only flags before a "-" turn a mode on.
_UNSUPPORTED_FLAG = re.compile(r"\(\?[^\W_]*(?:x|V1)")
# Recursion and subroutine calls: the engine expands a call repeated inside
# the group it calls while compiling, past anything _expanded_size can see.
_GROUP_CALL = re.compile(r"\(\?(?:R|[+-]?\d|&|P>)")
_INLINE_FLAGS = re.compile(r"\(\?[\w-]*\)")
_MEDIA_KINDS = frozenset({"image-url", "audio-url", "video-url", "document-url", "binary"})
_REF = re.compile(r"^\[?(\d+):(\d+):(\d+):(\d+)\]?$")

Scope = Literal["conversation", "all"]

_CONVERSATION = frozenset({"user", "assistant", "compaction summary", "saved plan"})

TOOL_TEXT_WEIGHT = 0.3
"""How much a word in a tool call or result counts against one in the
conversation. Measured on a converted 8-segment coding session: 0.3 found the
most answers in the top 20, with 0.2-0.4 within two points of it."""

# Results whose source is still there to fetch again, current rather than as
# it was: reading it again beats searching a stale copy, and these make up a
# large share of a transcript's text.
_REFETCHABLE_RESULTS = frozenset({
    "read", "read_file", "ls", "glob", "grep",
    "list_skills", "load_skill", "read_skill_resource",
    "read_todos", "write_todos", "add_todo", "update_todo_status", "remove_todo",
    "read_memory", "list_memory", "read_memory_entry", "search_memory",
    "read_active_plan", "list_plans", "current_time",
    "search_transcript", "read_transcript",
})


@dataclass(frozen=True)
class Entry:
    """One readable piece of the transcript: a message part or a record."""

    segment: int
    line: int
    part: int
    ts: str | None
    source: str
    text: str

    @property
    def conversation(self) -> bool:
        return self.source in _CONVERSATION

    def ref(self, offset: int) -> str:
        return f"{self.segment}:{self.line}:{self.part}:{offset}"


class _TooDeep(Exception):
    """A record nests deeper than :data:`MAX_TEXT_DEPTH`."""


@dataclass
class _Coverage:
    """Transcript text a search left out: older text past a limit, or records
    too large, too deeply nested, or too slow to search."""

    limit: str | None = None
    skipped_records: bool = False
    skipped_nested: bool = False
    slow_records: int = 0
    unread_tail: bool = False

    @property
    def partial(self) -> bool:
        return self.limit is not None or self.skipped_records or self.skipped_nested or bool(self.slow_records)

    def note(self) -> list[str]:
        notes = []
        if self.unread_tail:
            notes.append("(Search reached its read limit within a segment. Newer text was not searched.)")
        elif self.limit is not None:
            notes.append(f"(Only the newest part of this transcript was searched: it reached its {self.limit}. "
                         "Read a known ref for older text.)")
        if self.skipped_records:
            notes.append(f"(Records over {MAX_LINE_BYTES // (1024 * 1024)} MiB were not searched.)")
        if self.skipped_nested:
            notes.append("(Records nested too deeply to read were not searched.)")
        if self.slow_records:
            notes.append(f"({self.slow_records} {'record was' if self.slow_records == 1 else 'records were'} too complex "
                         "for this pattern to finish matching and not fully searched.)")
        return notes


def search(
    paths: Sequence[ReadableFile],
    query: str,
    *,
    regex: bool = False,
    scope: Scope = "all",
    limit: int = 20,
    _work: SearchWork | None = None,
) -> str:
    """Matches of ``query`` across the transcript, as text.

    Search selects the newest segments and retains their newest text within
    its limits; the segment the read budget ends in is searched from its
    end. A timeout shows matches found so far. Neither reports a plain
    no-match for unsearched text, and neither is an error: retrying cannot
    search more, and a ModelRetry would spend the tool's retry budget.
    """
    if not query.strip():
        raise TranscriptQueryError("The query is empty.")
    if len(query) > MAX_QUERY_CHARS:
        raise TranscriptQueryError(f"The query is limited to {MAX_QUERY_CHARS} characters.")
    limit = max(1, min(limit, MAX_RESULTS))
    work = _work or SearchWork()
    coverage = _Coverage()
    # Refuse a bad query before reading what may be the whole read budget.
    if regex:
        pattern = _compiled(query)
        return _listed(_newest_entries(paths, scope, work, coverage), query, pattern, limit, scope, work, coverage)
    terms = _terms(query)
    return _ranked(_newest_entries(paths, scope, work, coverage), query, terms, limit, scope, work, coverage)


def _newest_entries(paths: Sequence[ReadableFile], scope: Scope, work: SearchWork, coverage: _Coverage) -> list[Entry]:
    """The newest searchable entries that fit the read and text limits."""
    work.check()
    ordered = sorted(paths, key=_segment_number)
    chosen: list[ReadableFile] = []
    size = 0
    skip = 0
    for path in reversed(ordered):
        work.check()
        if size >= MAX_SOURCE_BYTES:
            coverage.limit = "read limit"
            break
        try:
            length = path.stat().st_size
        except OSError:
            continue
        chosen.append(path)
        if size + length > MAX_SOURCE_BYTES:
            # The budget ends inside this segment, often a large one before a
            # compaction: its end is the newest text the budget has room for.
            skip = size + length - MAX_SOURCE_BYTES
            coverage.limit = "read limit"
            break
        size += length
    window: deque[Entry] = deque()
    characters = 0
    for entry in _entries(list(reversed(chosen)), work, coverage, skip_bytes=skip):
        if scope != "all" and not entry.conversation:
            continue
        window.append(entry)
        characters += len(entry.text)
        while characters > MAX_SEARCH_CHARS or len(window) > MAX_ENTRIES:
            characters -= len(window.popleft().text)
            coverage.limit = coverage.limit or "text limit"
    return list(window)


def _terms(query: str) -> tuple[str, ...]:
    try:
        return search_terms(query, max_chars=MAX_QUERY_CHARS, max_terms=MAX_QUERY_TERMS)
    except ValueError as error:
        raise TranscriptQueryError(str(error)) from error


def _ranked(
    entries: list[Entry], query: str, terms: Sequence[str], limit: int, scope: Scope, work: SearchWork, coverage: _Coverage,
) -> str:
    """Messages holding the exact query first, then the most relevant ones
    holding any of its words."""
    phrase = bounded_regex.compile(r"\s+".join(re.escape(word) for word in query.split()), bounded_regex.IGNORECASE)
    exact = {}
    unchecked = len(entries)
    timed_out = False
    try:
        # Newest first, so running out of time still shows recent exact hits.
        for index in reversed(range(len(entries))):
            work.check()
            if found := phrase.search(entries[index].text, timeout=REGEX_TIMEOUT_SECONDS, concurrent=True):
                exact[index] = found.start()
            unchecked -= 1
        ranked = bm25_rank(
            ("conversation", "tool"),
            ((entry.text, "") if entry.conversation else ("", entry.text) for entry in entries),
            terms,
            weights=(1.0, TOOL_TEXT_WEIGHT),
            interrupted=work.interrupted,
        )
        work.check()
        if ranked is None:
            counts = []
            for index, entry in enumerate(entries):
                work.check()
                folded = entry.text.casefold()
                counts.append((index, sum(folded.count(term) for term in terms) * (1.0 if entry.conversation else TOOL_TEXT_WEIGHT)))
            ranked = sorted(((index, count) for index, count in counts if count), key=lambda item: (-item[1], -item[0]))
    except (TimeoutError, TranscriptTimeLimit):
        work.check_cancelled()
        if not exact:
            searched = (
                f'None of the newest {len(entries) - unchecked} messages hold the exact text "{query}"; '
                f"the search reached its time limit with {unchecked} older messages unchecked"
                if unchecked else
                f'No messages hold the exact text "{query}", and ranking by its words reached its time limit'
            )
            return "\n".join([f"{searched}. Use more specific keywords.", *coverage.note()])
        timed_out, ranked = True, []
    order = {index: rank for rank, (index, _score) in enumerate(ranked)}
    hits = sorted(set(exact) | set(order), key=lambda index: (index not in exact, order.get(index, len(order)), -index))
    if not hits:
        return _no_matches(query, scope, coverage)
    shown = f", best {limit} shown" if len(hits) > limit else ""
    noun = "message matches" if len(hits) == 1 else "messages match"
    phrased = (
        f"; {len(exact)} {'holds' if len(exact) == 1 else 'hold'} the exact text"
        if len(terms) > 1 and exact else ""
    )
    if timed_out:
        lines = [f'{len(hits)} {noun} the exact text "{query}" before the search reached its time limit{shown}, newest first:']
    else:
        lines = [f'{len(hits)} {noun} "{query}"{phrased}{shown}, best first:']
    lines.extend(coverage.note())
    for index in hits[:limit]:
        work.check_cancelled()
        entry = entries[index]
        focus = exact[index] if index in exact else _focus(entry.text, terms, work)
        lines.extend(_result(entry, focus, focus))
    return "\n".join(lines)


def _compiled(query: str) -> Any:  # regex.Pattern is built at runtime, untypeable
    size = _expanded_size(query)
    if size is None:
        raise TranscriptQueryError("Invalid regular expression: unbalanced parentheses.")
    if size > MAX_REGEX_EXPANSION:
        raise TranscriptQueryError(
            f"The regex repeats too much: counted repeats may expand to at most {MAX_REGEX_EXPANSION} "
            "characters. Use smaller counts, or + and * instead."
        )
    try:
        return bounded_regex.compile(query, bounded_regex.IGNORECASE)
    except (bounded_regex.error, RecursionError, OverflowError) as error:
        raise TranscriptQueryError(f"Invalid regular expression: {error}") from error


def _listed(
    entries: list[Entry], query: str, pattern: Any, limit: int, scope: Scope, work: SearchWork, coverage: _Coverage,
) -> str:
    """Every match of a regular expression, newest first."""
    newest: list[tuple[Entry, int, int]] = []
    total = 0
    visited = 0
    stopped = None
    # Newest first, so a work limit still leaves the most recent matches.
    for entry in reversed(entries):
        found = []
        try:
            work.check()
            for match in pattern.finditer(entry.text, timeout=REGEX_TIMEOUT_SECONDS, concurrent=True):
                work.check()
                visited += 1
                if visited > MAX_REGEX_MATCHES:
                    stopped = "match limit"
                    break
                if match.end() > match.start():
                    found.append((entry, match.start(), match.end()))
        except TimeoutError:
            # One slow record, often a huge tool result, need not end the
            # search; a pattern slow on several is the problem itself.
            work.check_cancelled()
            coverage.slow_records += 1
            if coverage.slow_records >= MAX_SLOW_RECORDS:
                stopped = "complexity limit"
        except TranscriptTimeLimit:
            work.check_cancelled()
            stopped = "time limit"
        total += len(found)
        if (room := limit - len(newest)) > 0:
            newest.extend(reversed(found[-room:]))
        if stopped:
            break
    if not total:
        if stopped:
            advice = "simplify the pattern or use keywords" if stopped == "complexity limit" else "narrow the pattern"
            return "\n".join([f"No matches for /{query}/ before the search reached its {stopped}; {advice}.", *coverage.note()])
        return _no_matches(query, scope, coverage)
    count = f"At least {total}" if stopped else str(total)
    stop = f" before the search reached its {stopped}" if stopped else ""
    shown = f", newest {len(newest)} shown" if total > len(newest) else ""
    lines = [f'{count} match{"es" if total != 1 else ""} for /{query}/{stop}{shown}, newest first:']
    lines.extend(coverage.note())
    for entry, start, end in newest:
        lines.extend(_result(entry, start, end))
    return "\n".join(lines)


def _expanded_size(pattern: str) -> int | None:
    """About how many items ``pattern`` holds once each counted repeat is
    written out ``minimum`` times, as the regex module compiles it.

    Sequences add, nesting multiplies. It errs toward larger: anything it
    cannot parse counts as one item, and alternatives add up. It skips only
    what the engine ignores too: a set's contents, comments and inline flags.
    None when its parentheses do not balance: either the pattern is invalid or this parse
    lost track of its groups, and either way its size is unknown. Raises for
    the constructs it cannot follow; checking them here, past escapes and
    sets, keeps a literal ``\\(?x`` or ``[(?1]`` from reading as one.
    """
    sizes = [0]  # Size of each open group's contents so far.
    last = 0  # Size of the item a following repeat would repeat.
    index = 0
    while index < len(pattern):
        char = pattern[index]
        if char == "(" and _UNSUPPORTED_FLAG.match(pattern, index):
            raise TranscriptQueryError(
                "Verbose-mode ((?x)) and version-1 ((?V1)) regexes are not supported; write the pattern without them."
            )
        if char == "(" and _GROUP_CALL.match(pattern, index):
            raise TranscriptQueryError(
                "Recursive patterns and group calls ((?R), (?1), (?&name)) are not supported; repeat the group instead."
            )
        if char == "\\":
            # Only the escaped character: braces after it, as in \p{L} or
            # \g{100000000}, are read below, where a count still counts.
            index += 2
            last = 1
        elif char == "[":
            index += 1
            if pattern.startswith("^", index):
                index += 1
            if pattern.startswith("]", index):
                index += 1
            while index < len(pattern) and pattern[index] != "]":
                index += 2 if pattern[index] == "\\" else 1
            index += 1
            last = 1
        elif pattern.startswith("(?#", index):
            # A comment ends at its first unescaped ")" and repeats nothing.
            index += 3
            while index < len(pattern) and pattern[index] != ")":
                index += 2 if pattern[index] == "\\" else 1
            index += 1
            continue
        elif flags := _INLINE_FLAGS.match(pattern, index):
            # Inline flags are not an item: a count after (?i) repeats what
            # came before it.
            index = flags.end()
            continue
        elif char == "(":
            sizes.append(0)
            index += 1
            last = 0
            continue
        elif char == ")":
            index += 1
            if len(sizes) == 1:
                return None
            last = max(sizes.pop(), 1)
        elif repeat := _COUNTED_REPEAT.match(pattern, index):
            index = repeat.end()
            minimum = int(repeat.group(1) or 0)
            if minimum > 1:
                sizes[-1] += last * (minimum - 1)
                last *= minimum
            continue
        else:
            index += 1
            last = 1
        sizes[-1] += last
    return sizes[0] if len(sizes) == 1 else None


def _focus(text: str, terms: Sequence[str], work: SearchWork) -> int:
    """Where the most distinct query words appear close together."""
    folded = text.casefold()
    best, position = 0, 0
    for term in terms:
        # Results are already found; only a cancelled call stops showing them.
        work.check_cancelled()
        start = folded.find(term)
        for _ in range(200):
            if start < 0:
                break
            near = folded[max(0, start - SNIPPET_CHARS): start + SNIPPET_CHARS]
            hits = sum(word in near for word in terms)
            if hits > best:
                best, position = hits, start
            start = folded.find(term, start + 1)
    return position


def _result(entry: Entry, start: int, end: int) -> list[str]:
    begin = max(0, start - SNIPPET_CHARS)
    stop = min(len(entry.text), end + SNIPPET_CHARS, begin + 2 * SNIPPET_CHARS)
    # Keep line boundaries, so instruction-shaped text such as SYSTEM: on a new
    # line stays recognizable, but indent them: a stored line must never read
    # as a result header of its own.
    snippet = "\n  ".join(entry.text[begin:stop].splitlines())
    return [
        f"[{entry.ref(begin)}] {_when(entry.ts)} · {entry.source}",
        f"  {'…' if begin else ''}{snippet}{'…' if stop < len(entry.text) else ''}",
    ]


def _no_matches(query: str, scope: Scope, coverage: _Coverage) -> str:
    wider = ' Set scope="all" to include tool calls and their results.' if scope == "conversation" else ""
    if not coverage.partial:
        return f'No matches for "{query}" in this conversation\'s transcript.{wider}'
    return "\n".join([
        f'No matches for "{query}" in the part of this transcript that was searched.{wider}',
        *coverage.note(),
        'Try more specific keywords, scope="conversation", or read a known ref.',
    ])


def read(paths: Sequence[ReadableFile], ref: str, *, chars: int = DEFAULT_READ_CHARS, _work: SearchWork | None = None) -> str:
    """Up to ``chars`` characters of one entry, from the ref's offset."""
    parsed = _REF.match(ref.strip())
    if parsed is None:
        raise TranscriptQueryError("A ref looks like 2:41:0:1520 (segment:line:part:offset).")
    segment, line, part, offset = (int(group) for group in parsed.groups())
    path = next((path for path in paths if _segment_number(path) == segment), None)
    entry = next(
        (
            entry
            for entry in (_entries([path], _work or SearchWork(), line_number=line) if path is not None else ())
            if (entry.line, entry.part) == (line, part)
        ),
        None,
    )
    if entry is None:
        raise TranscriptQueryError(f"Nothing in this conversation's transcript at [{ref}].")
    chars = max(200, min(chars, MAX_READ_CHARS))
    begin = min(offset, len(entry.text))
    stop = min(len(entry.text), begin + chars)
    header = (
        f"[{entry.ref(begin)}] {_when(entry.ts)} · {entry.source} · "
        f"characters {begin}-{stop} of {len(entry.text)}"
    )
    around = [
        *([f"Earlier text: [{entry.ref(max(0, begin - chars))}]"] if begin else []),
        *([f"More follows: [{entry.ref(stop)}]"] if stop < len(entry.text) else []),
    ]
    return "\n".join([header, entry.text[begin:stop], *around])


def _entries(
    paths: Sequence[ReadableFile],
    work: SearchWork,
    coverage: _Coverage | None = None,
    *,
    line_number: int | None = None,
    skip_bytes: int = 0,
) -> Iterator[Entry]:
    """Readable entries in order. With ``coverage``, a search skips a record
    over the line or nesting limit and stops at the read limit instead of
    failing; ``skip_bytes`` leaves out the first segment's oldest records.

    A known ref seeks past preceding records, oversized ones included, without
    parsing them; only the deadline bounds that. Its requested record still
    obeys the line and nesting limits.
    """
    consumed = 0
    for index, path in enumerate(sorted(paths, key=_segment_number)):
        work.check()
        segment = _segment_number(path)
        try:
            handle = path.open("rb")
        except OSError:
            continue
        with handle:
            number = 0
            if line_number is not None:
                if not _seek_line(handle, line_number, work):
                    continue
                number = line_number - 1
            elif skip_bytes and index == 0:
                number = _skip_prefix(handle, skip_bytes, work)
            while line_number is None or number < line_number:
                work.check()
                raw = handle.readline(min(MAX_LINE_BYTES, MAX_SOURCE_BYTES - consumed) + 1)
                if not raw:
                    break
                consumed += len(raw)
                number += 1
                if coverage is not None and consumed <= MAX_SOURCE_BYTES and len(raw) > MAX_LINE_BYTES:
                    # Skip one oversized record but keep its line number.
                    while not raw.endswith(b"\n") and consumed <= MAX_SOURCE_BYTES:
                        work.check()
                        raw = handle.readline(min(MAX_LINE_BYTES, MAX_SOURCE_BYTES - consumed) + 1)
                        if not raw:
                            break
                        consumed += len(raw)
                    if consumed <= MAX_SOURCE_BYTES:
                        coverage.skipped_records = True
                        continue
                if consumed > MAX_SOURCE_BYTES or len(raw) > MAX_LINE_BYTES:
                    if coverage is not None:
                        coverage.limit = coverage.limit or "read limit"
                        coverage.unread_tail = True
                        return
                    raise TranscriptQueryError("Transcript retrieval reached its read limit; read a known ref in a smaller segment.")
                try:
                    line = json.loads(raw.decode("utf-8", errors="replace"))
                    readable = _readable(line) if isinstance(line, dict) else []
                except (RecursionError, _TooDeep) as error:
                    # One deeply nested record must not make the rest unsearchable.
                    if coverage is None:
                        raise TranscriptQueryError("Transcript record exceeds the nesting limit.") from error
                    coverage.skipped_nested = True
                    continue
                except ValueError:
                    continue
                work.check()
                for part, (source, text) in enumerate(readable):
                    work.check()
                    if text.strip():
                        yield Entry(segment, number, part, line.get("ts"), source, text)


def _seek_line(handle: BinaryIO, line_number: int, work: SearchWork) -> bool:
    """Position ``handle`` at the start of 1-based ``line_number``, or return
    False when the file has fewer lines."""
    if line_number < 1:
        return False
    remaining = line_number - 1
    offset = 0
    while remaining:
        work.check()
        chunk = handle.read(_SKIP_CHUNK_BYTES)
        if not chunk:
            return False
        count = chunk.count(b"\n")
        if count < remaining:
            remaining -= count
            offset += len(chunk)
            continue
        end = -1
        for _ in range(remaining):
            end = chunk.index(b"\n", end + 1)
        handle.seek(offset + end + 1)
        return True
    return True


def _skip_prefix(handle: BinaryIO, size: int, work: SearchWork) -> int:
    """Skip at least ``size`` bytes, ending on a record boundary; return the
    number of lines skipped."""
    lines = 0
    last = b"\n"
    while size > 0:
        work.check()
        chunk = handle.read(min(size, _SKIP_CHUNK_BYTES))
        if not chunk:
            return lines
        lines += chunk.count(b"\n")
        last = chunk[-1:]
        size -= len(chunk)
    while last != b"\n":
        # Finish the record the cut landed in.
        work.check()
        rest = handle.readline(_SKIP_CHUNK_BYTES)
        if not rest:
            break
        last = rest[-1:]
        if last == b"\n":
            lines += 1
    return lines


def _readable(line: dict[str, Any]) -> list[tuple[str, str]]:
    kind = line.get("kind")
    if kind == "model_message":
        payload = line.get("payload")
        parts = payload.get("parts") if isinstance(payload, dict) else None
        return [found for part in parts if isinstance(part, dict) and (found := _part(part)) is not None] if isinstance(parts, list) else []
    if kind == "compaction":
        return [("compaction summary", _text(line.get("summary")))]
    if kind == "runtime_activity":
        record = line.get("record")
        return [("runtime update", _text(record.get("content") if isinstance(record, dict) else None))]
    if kind == "plan_saved":
        return [("saved plan", _text(line.get("content")))]
    return []


def _part(part: dict[str, Any]) -> tuple[str, str] | None:
    kind = part.get("part_kind")
    tool = part.get("tool_name") or "tool"
    if kind == "user-prompt":
        text = _text(part.get("content"))
        return ("runtime note" if text.lstrip().startswith("<runtime_context") else "user", text)
    if kind == "text":
        return ("assistant", _text(part.get("content")))
    if kind == "tool-call":
        args = part.get("args")
        return (f"tool call: {tool}", args if isinstance(args, str) else _text(args))
    if kind == "tool-return":
        if tool in _REFETCHABLE_RESULTS:
            return None
        return (f"tool result: {tool}", _text(part.get("content")))
    if kind == "retry-prompt":
        return (f"tool error: {tool}", _text(part.get("content")))
    return None


def _text(value: Any, depth: int = 0) -> str:
    """The readable text of a part's content; media is named, not inlined."""
    if depth > MAX_TEXT_DEPTH:
        raise _TooDeep
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(text for item in value if (text := _text(item, depth + 1)))
    if isinstance(value, dict) and isinstance(kind := value.get("kind"), str) and kind in _MEDIA_KINDS:
        # Tool output is arbitrary JSON: a "kind" key need not be a string.
        return f"[{kind}]"
    if isinstance(value, dict):
        # Decode structured tool output too. JSON-escaping a nested stdout
        # string hides line-anchored injection patterns from the input probe.
        return "\n".join(f"{key}:\n{_text(item, depth + 1)}" for key, item in value.items())
    return json.dumps(value, ensure_ascii=False, default=str)


def _segment_number(path: ReadableFile) -> int:
    match = _SEGMENT.search(path.name)
    return int(match.group(1)) if match else -1


def _when(ts: Any) -> str:
    if not isinstance(ts, str) or len(ts) < 16:
        return "unknown time"
    utc = ts.endswith(("Z", "+00:00"))
    return ts[:16].replace("T", " ") + (" UTC" if utc else "")
