"""Hydrate authored user text and Runtime-authoritative attachment parts."""

from __future__ import annotations

from typing import Any

from cairnly_sdk.chat.content_parts import ImagePart, ScratchRefPart

from local_runtime.scratchpad.schema import find_scratch_tokens


def _is_user_prompt(payload: dict[str, Any]) -> bool:
    if payload.get("kind") != "request":
        return False
    parts = payload.get("parts") or []
    return any(isinstance(p, dict) and p.get("part_kind") == "user-prompt" for p in parts)

def _part_text(part: dict[str, Any]) -> str | None:
    content = part.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        for item in content:
            if isinstance(item, str):
                return item
            if isinstance(item, dict) and item.get("type") == "text":
                text = item.get("text")
                if isinstance(text, str):
                    return text
    return None

def _first_text(line_or_payload: dict[str, Any]) -> str:
    """The text of a saved request as the chat shows it.

    A request the run merged the runtime's own notices into
    (``<runtime_context>``, which lead it) lists what the user wrote in
    ``runtime_user_prompts``: that text is the message, not whichever part
    comes first.
    """
    payload = line_or_payload.get("payload") or line_or_payload
    parts = [p for p in payload.get("parts") or [] if isinstance(p, dict)]
    authored = (payload.get("metadata") or {}).get("runtime_user_prompts")
    if isinstance(authored, list) and authored:
        for p in parts:
            text = _part_text(p)
            if p.get("part_kind") == "user-prompt" and text is not None and text in authored:
                return text
    for p in parts:
        if p.get("part_kind") in {"user-prompt", "text"} and (text := _part_text(p)) is not None:
            return text
    return ""

def _user_image_parts(payload: dict[str, Any]) -> list[dict[str, Any]] | None:
    parts: list[dict[str, Any]] = []
    for payload_part in payload.get("parts") or []:
        if not isinstance(payload_part, dict) or payload_part.get("part_kind") != "user-prompt":
            continue
        content = payload_part.get("content")
        if not isinstance(content, list):
            continue
        for index, item in enumerate(content):
            if not isinstance(item, dict):
                continue
            kind = item.get("kind") or item.get("type")
            if kind not in {"image-url", "image"}:
                continue
            url = item.get("url")
            if not isinstance(url, str) or not url:
                continue
            media_type = item.get("media_type") or item.get("mediaType")
            file_name = item.get("file_name") or item.get("fileName")
            file_size = item.get("file_size") or item.get("fileSize") or 0
            parts.append(
                ImagePart(
                    url=url,
                    media_type=media_type
                    if isinstance(media_type, str) and media_type
                    else "image/jpeg",
                    file_name=file_name if isinstance(file_name, str) else "",
                    file_size=file_size if isinstance(file_size, int) else 0,
                    order=index + 1,
                ).model_dump(mode="python")
            )
    return parts or None

def _user_content_parts(payload: dict[str, Any], ui: dict[str, Any]) -> list[dict[str, Any]] | None:
    """Restore runtime-authoritative user attachments for transcript hydration."""
    parts = list(_user_image_parts(payload) or [])
    visible_refs: set[tuple[str, str]] = set()
    for payload_part in payload.get("parts") or []:
        if not isinstance(payload_part, dict) or payload_part.get("part_kind") != "user-prompt":
            continue
        content = payload_part.get("content")
        text_segments = [content] if isinstance(content, str) else content
        if not isinstance(text_segments, list):
            continue
        for segment in text_segments:
            if not isinstance(segment, str):
                continue
            visible_refs.update(
                (identity.scratch_type.value, identity.ref_id)
                for _start, _end, identity in find_scratch_tokens(segment)
            )
    raw_refs = ui.get("scratch_refs")
    if isinstance(raw_refs, list):
        for raw in raw_refs:
            if not isinstance(raw, dict):
                continue
            try:
                validated = ScratchRefPart.model_validate(raw)
                if (str(validated.scratch_type), validated.ref_id) not in visible_refs:
                    continue
                parts.append(validated.model_dump(mode="python"))
            except Exception:
                # A malformed sidecar must not make the whole transcript
                # unreadable. It remains visible as the literal prompt token.
                continue
    return parts or None
