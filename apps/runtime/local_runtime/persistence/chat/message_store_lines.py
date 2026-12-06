"""Stateless helpers ``MessageStore`` uses to read and shape JSONL lines."""

from __future__ import annotations

import os
import re
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from pydantic_ai.messages import (
    ModelMessage,
    ModelMessagesTypeAdapter,
)

from local_runtime.persistence.chat.message_dump import dump_messages
from local_runtime.persistence.chat.steering_metadata import metadata_steering_entries
from local_runtime.persistence.chat.ui_index import is_ui_index
from local_runtime.persistence.files.confined_read import ConfinedFile
from local_runtime.persistence.files.jsonl import (
    read_jsonl_dicts,
    read_jsonl_dicts_containing,
)
from local_runtime.persistence.files.segment_publication import publish_segment
from local_runtime.scratchpad.schema import find_scratch_tokens


def _is_fork_point(line: dict[str, Any], message_id: str) -> bool:
    """Whether a fork ending at ``message_id`` ends at ``line``.

    A model message matches by its id or a steering entry merged into it
    (``_message_line_matches``). A turn that ended before any output saved no
    model message: its UI record carries its ``turn_meta`` id, and a fork from
    it ends at that line.
    """
    if line.get("kind") == "turn_meta":
        return line.get("id") == message_id
    return _message_line_matches(line, message_id)


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def _submission_candidate(line: dict[str, Any]) -> tuple[str, str, str] | None:
    """Return ``(submission_id, message_id, payload_hash)`` from durable metadata."""

    if line.get("kind") == "submission":
        submission_id = line.get("submission_id")
        message_id = line.get("user_message_id")
        payload_hash = line.get("submission_payload_hash")
    elif line.get("kind") == "model_message":
        ui = line.get("ui")
        if not isinstance(ui, dict):
            return None
        submission_id = ui.get("submission_id")
        message_id = line.get("id")
        payload_hash = ui.get("submission_payload_hash")
    else:
        return None

    if not (
        isinstance(submission_id, str) and submission_id
        and isinstance(message_id, str) and message_id
        and isinstance(payload_hash, str) and payload_hash
    ):
        return None
    return submission_id, message_id, payload_hash


def _segment_context_info(
    *,
    tokens: int | None = None,
    context_window: int | None = None,
    llm_id: str | None = None,
    harness_mode: str | None = None,
    source: str = "unknown",
) -> dict[str, Any]:
    return {
        "tokens": max(0, int(tokens or 0)),
        "context_window": int(context_window) if context_window else None,
        "llm_id": llm_id,
        "harness_mode": harness_mode,
        "source": source,
        "updated_at": _now_iso(),
    }


def _dump_messages(messages: list[ModelMessage]) -> list[dict[str, Any]]:
    """Serialize ModelMessages to JSON-safe dicts via the native adapter."""
    return dump_messages(messages)


def _load_messages(payloads: list[dict[str, Any]]) -> list[ModelMessage]:
    return ModelMessagesTypeAdapter.validate_python(payloads)


def _steering_entries_for_line(line: dict[str, Any]) -> list[dict[str, Any]]:
    return metadata_steering_entries((line.get("payload") or {}).get("metadata"))


def _steering_for_message(line: dict[str, Any], message_id: str) -> dict[str, Any] | None:
    return next((entry for entry in _steering_entries_for_line(line) if entry.get("event_id") == message_id), None)


def _message_line_matches(line: dict[str, Any], message_id: str) -> bool:
    return line.get("kind") == "model_message" and (
        line.get("id") == message_id or _steering_for_message(line, message_id) is not None
    )


def _steering_prefix(line: dict[str, Any], message_id: str, *, inclusive: bool = False) -> dict[str, Any] | None:
    """Keep completed returns and guidance up to one merged input boundary."""
    entries = _steering_entries_for_line(line)
    index = next((i for i, entry in enumerate(entries) if entry.get("event_id") == message_id), None)
    if index is None:
        return None
    payload = line["payload"]
    parts = payload.get("parts") or []
    user_positions = [i for i, part in enumerate(parts) if part.get("part_kind") == "user-prompt"]
    # Earlier versions of steering_message always emitted two prompt parts.
    counts = [entry.get("prompt_part_count", 2) for entry in entries]
    if any(not isinstance(count, int) or count < 1 for count in counts) or sum(counts) > len(user_positions):
        raise ValueError("Stored steering request has invalid prompt boundaries")
    retained = index + int(inclusive)
    user_count = len(user_positions) - sum(counts) + sum(counts[:retained])
    boundary = user_positions[user_count] if user_count < len(user_positions) else len(parts)
    if boundary == 0:
        return None
    metadata = dict(payload.get("metadata") or {})
    if retained:
        metadata["runtime_steering"] = entries[:retained]
    else:
        metadata.pop("runtime_steering", None)
    authorized = metadata.get("runtime_user_prompts")
    if isinstance(authorized, list):
        removed = sum(entry.get("source") == "user" for entry in entries[retained:])
        metadata["runtime_user_prompts"] = authorized[:-removed] if removed else authorized
    return {
        **line, "id": _new_id("msg") if line.get("id") == message_id and not inclusive else line["id"],
        "payload": {**payload, "parts": parts[:boundary], "metadata": metadata},
    }


def _raw_scratch_refs_for_line(line: dict[str, Any]) -> list[Any]:
    """Return the structured Scratchpad sidecars carried by one history line."""

    kind = line.get("kind")
    if kind == "compaction":
        raw_refs = line.get("scratch_refs")
        return raw_refs if isinstance(raw_refs, list) else []
    if kind == "model_message":
        payload = line.get("payload")
        if not isinstance(payload, dict):
            return []
        parts = payload.get("parts")
        if not isinstance(parts, list) or not any(
            isinstance(part, dict) and part.get("part_kind") == "user-prompt" for part in parts
        ):
            return []
        ui = line.get("ui")
        raw_refs = ui.get("scratch_refs") if isinstance(ui, dict) else None
        refs = list(raw_refs) if isinstance(raw_refs, list) else []
        for entry in metadata_steering_entries(payload.get("metadata")):
            record = entry.get("record")
            parts = record.get("content_parts") if isinstance(record, dict) else None
            if isinstance(parts, list):
                refs.extend(part for part in parts if isinstance(part, dict) and part.get("type") == "scratch_ref")
        return refs
    if kind == "turn_meta":
        ui = line.get("ui")
        content_parts = ui.get("content_parts") if isinstance(ui, dict) else None
        if not isinstance(content_parts, list):
            return []
        return [
            part
            for part in content_parts
            if isinstance(part, dict) and part.get("type") == "scratch_ref"
        ]
    return []


def _user_prompt_scratch_identities(
    line: dict[str, Any],
) -> set[tuple[str, str]] | None:
    """Return exact typed tokens visible in one persisted user message."""

    if line.get("kind") != "model_message":
        return None
    payload = line.get("payload")
    if not isinstance(payload, dict):
        return set()
    identities: set[tuple[str, str]] = set()
    for part in payload.get("parts") or []:
        if not isinstance(part, dict) or part.get("part_kind") != "user-prompt":
            continue
        content = part.get("content")
        text_segments = [content] if isinstance(content, str) else content
        if not isinstance(text_segments, list):
            continue
        for segment in text_segments:
            if not isinstance(segment, str):
                continue
            identities.update(
                (identity.scratch_type.value, identity.ref_id)
                for _start, _end, identity in find_scratch_tokens(segment)
            )
    return identities


def _validated_scratch_refs_from_lines(lines: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Collect valid, ordered Scratchpad sidecars from persisted history lines."""

    from cairnly_sdk.chat.content_parts import ScratchRefPart

    ordered: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for line in lines:
        visible_user_refs = _user_prompt_scratch_identities(line)
        for raw in _raw_scratch_refs_for_line(line):
            if not isinstance(raw, dict):
                continue
            try:
                validated = ScratchRefPart.model_validate(raw)
            except Exception:
                # Corrupt legacy metadata never promotes literal prompt text.
                continue
            identity_key = (str(validated.scratch_type), validated.ref_id)
            if visible_user_refs is not None and identity_key not in visible_user_refs:
                # Structured metadata is necessary but not sufficient: the
                # same exact token must still be model-visible in this user
                # message.  Stale/corrupt sidecars cannot expose local files.
                continue
            if identity_key in seen:
                continue
            seen.add(identity_key)
            ordered.append(validated.model_dump(mode="json"))
    return ordered


def _scratch_refs_surviving_summary(
    lines: list[dict[str, Any]], summary: str
) -> list[dict[str, Any]]:
    """Carry only trusted refs whose exact canonical token survived compaction."""

    available = {
        (part["scratch_type"], part["ref_id"]): part
        for part in _validated_scratch_refs_from_lines(lines)
    }
    surviving: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for _start, _end, identity in find_scratch_tokens(summary):
        key = (identity.scratch_type.value, identity.ref_id)
        part = available.get(key)
        if part is None or key in seen:
            continue
        seen.add(key)
        surviving.append({**part, "order": len(surviving)})
    return surviving


_SUBMISSION_ID = re.compile(r"sub_[A-Za-z0-9_-]+")


def _find_submission_in(files: list[Path], submission_id: str) -> tuple[str, str] | None:
    # Validated submission IDs are serialized verbatim, so a byte search finds
    # every line naming one; anything else is read in full.
    needle = submission_id.encode() if _SUBMISSION_ID.fullmatch(submission_id) else None
    found: tuple[str, str] | None = None
    for file in files:
        lines = _iter_jsonl(file) if needle is None else read_jsonl_dicts_containing(file, needle)
        for line in lines:
            candidate = _submission_candidate(line)
            if candidate is None or candidate[0] != submission_id:
                continue
            _, message_id, payload_hash = candidate
            durable = (message_id, payload_hash)
            if found is not None and found != durable:
                raise RuntimeError(
                    f"Conflicting durable records for submission {submission_id!r}"
                )
            found = durable
    return found


def _file_identity(file: Path) -> tuple[int | None, int | None, int | None]:
    try:
        stat = os.stat(file)
    except FileNotFoundError:
        return (None, None, None)
    return (stat.st_ino, stat.st_size, stat.st_mtime_ns)


def _iter_jsonl(file: Path | ConfinedFile) -> list[dict[str, Any]]:
    """Read a JSONL file, skipping any partial trailing line."""
    return read_jsonl_dicts(file)


def _clear_segment_files(folder: Path) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    for old_file in folder.glob("segment-*.jsonl"):
        old_file.unlink(missing_ok=True)
    for index in folder.glob(".segment-*"):
        if is_ui_index(index):
            index.unlink(missing_ok=True)


def _publish_and_read(file: Path) -> list[dict[str, Any]]:
    publish_segment(file)
    return _iter_jsonl(file)
