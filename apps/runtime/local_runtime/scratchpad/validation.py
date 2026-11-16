"""Validation and normalization of Scratchpad identifiers, names and references."""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any

from pydantic import ValidationError

from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.manifest import ScratchpadManifestError
from local_runtime.scratchpad.schema import (
    ScratchClaim,
    ScratchRef,
    ScratchRefInput,
    contains_ascii_control,
    find_scratch_tokens,
)

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


_DRAFT_ID_RE = re.compile(r"^draft_[A-Za-z0-9_-]{8,96}$")


_REF_ID_RE = re.compile(r"^ref_[A-Za-z0-9_-]{8,96}$")


_UPLOAD_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{7,99}$")


def require_ordered_scratch_refs(prompt: str, refs: Sequence[ScratchRefInput]) -> None:
    """Every structured reference must appear, in order, as a token in the prompt."""
    tokens = find_scratch_tokens(prompt)
    cursor = 0
    for ref in refs:
        matched = next(
            (index for index in range(cursor, len(tokens)) if tokens[index][2] == ref), None
        )
        if matched is None:
            raise ScratchpadError(
                "scratchpad_reference_not_in_prompt",
                "Every structured Scratchpad reference must have an ordered token in the prompt",
                status_code=422,
            )
        cursor = matched + 1


def validate_runtime_id(value: str, kind: str) -> str:
    if _SAFE_ID_RE.fullmatch(value) is None:
        raise ScratchpadError(
            f"scratchpad_invalid_{kind}_id",
            f"Invalid {kind} ID",
            status_code=422,
        )
    return value


def validate_draft_id(value: str) -> None:
    if _DRAFT_ID_RE.fullmatch(value) is None:
        raise ScratchpadError(
            "scratchpad_invalid_draft_id",
            "Invalid Scratchpad draft ID",
            status_code=422,
        )


def validate_ref_id(value: str) -> None:
    if _REF_ID_RE.fullmatch(value) is None:
        raise ScratchpadError(
            "scratchpad_invalid_reference",
            "Invalid Scratchpad reference ID",
            status_code=422,
        )


def validate_upload_id(upload_id: str) -> str:
    if _UPLOAD_ID_RE.fullmatch(upload_id) is None:
        raise ScratchpadError(
            "scratchpad_invalid_upload_id",
            "Scratchpad upload ID is invalid",
            status_code=422,
        )
    return upload_id


def validate_user_message_id(user_message_id: str) -> str:
    normalized = str(user_message_id).strip()
    if not normalized or len(normalized) > 256 or contains_ascii_control(normalized):
        raise ScratchpadError(
            "scratchpad_invalid_message_id",
            "Scratchpad user message ID is invalid",
            status_code=422,
        )
    return normalized


def validate_submission_id(submission_id: str | None) -> str | None:
    if submission_id is None:
        return None
    try:
        # Reuse the persisted claim model's bounded protocol contract.
        return ScratchClaim(
            claim_id="claim_0000000000",
            source_draft_id="draft_00000000",
            refs=[],
            user_message_id="msg",
            submission_id=submission_id,
        ).submission_id
    except ValidationError as exc:
        raise ScratchpadError(
            "scratchpad_invalid_submission_id",
            "Scratchpad submission ID is invalid",
            status_code=422,
        ) from exc


def normalize_display_name(value: str, *, fallback: str) -> str:
    candidate = value.replace("\\", "/").rsplit("/", 1)[-1].strip()
    candidate = "".join(char for char in candidate if not contains_ascii_control(char))
    if not candidate or candidate in {".", ".."}:
        candidate = fallback
    while len(candidate.encode("utf-8")) > 180:
        candidate = candidate[:-1]
    return candidate or fallback


def normalize_media_type(value: str) -> str:
    normalized = value.strip().lower() or "application/octet-stream"
    if len(normalized) > 255 or contains_ascii_control(normalized):
        raise ScratchpadError(
            "scratchpad_invalid_media_type",
            "Scratchpad media type is invalid",
            status_code=422,
        )
    return normalized


def normalize_ref_inputs(
    refs: Sequence[ScratchRefInput] | Sequence[dict[str, Any]],
) -> list[ScratchRefInput]:
    normalized: list[ScratchRefInput] = []
    try:
        for ref in refs:
            normalized.append(
                ref if isinstance(ref, ScratchRefInput) else ScratchRefInput.model_validate(ref)
            )
    except ValidationError as exc:
        raise ScratchpadError(
            "scratchpad_invalid_reference",
            "Scratchpad reference identity is invalid",
            status_code=422,
        ) from exc
    identities = {(ref.scratch_type, ref.ref_id) for ref in normalized}
    if len(identities) != len(normalized):
        raise ScratchpadError(
            "scratchpad_duplicate_reference",
            "Scratchpad reference list contains duplicates",
            status_code=422,
        )
    return normalized


def ref_payload(item: ScratchRef) -> dict[str, Any]:
    return item.model_dump(
        include={
            "type",
            "scratch_type",
            "ref_id",
            "token",
            "provider_id",
            "display_name",
            "target",
            "annotation",
        }
    )


def same_ref(left: ScratchRef, right: ScratchRef) -> bool:
    return ref_payload(left) == ref_payload(right)


def require_owner(actual: str, expected: str, *, resource: str) -> None:
    if actual != expected:
        raise ScratchpadError(
            "scratchpad_forbidden",
            f"{resource} belongs to a different user",
            status_code=403,
        )


def manifest_error(exc: ScratchpadManifestError) -> ScratchpadError:
    return ScratchpadError(
        "scratchpad_manifest_invalid",
        "Scratchpad manifest is unreadable or invalid",
        status_code=500,
    )
