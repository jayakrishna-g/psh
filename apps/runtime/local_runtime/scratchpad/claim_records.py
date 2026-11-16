"""Pure checks on claim records: identities, pending claims and chat projections."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from typing import Any

from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.schema import (
    ChatScratchpadManifest,
    ScratchChatItem,
    ScratchClaim,
    ScratchClaimTransaction,
    ScratchRefInput,
)


def make_claim_id(
    *,
    draft_id: str,
    chat_id: str,
    refs: Sequence[ScratchRefInput],
    user_message_id: str,
    submission_id: str | None = None,
) -> str:
    identity: dict[str, Any] = {
        "chat_id": chat_id,
        "draft_id": draft_id,
        "refs": [ref.model_dump(mode="json") for ref in refs],
        "user_message_id": user_message_id,
    }
    if submission_id is not None:
        identity["submission_id"] = submission_id
    payload = json.dumps(
        identity,
        separators=(",", ":"),
        sort_keys=True,
    )
    return f"claim_{hashlib.sha256(payload.encode('utf-8')).hexdigest()[:40]}"


def require_no_pending_claim(
    pending_transactions: Sequence[Any], refs: Sequence[ScratchRefInput]
) -> None:
    requested_ref_ids = {ref.ref_id for ref in refs}
    for pending in pending_transactions:
        if requested_ref_ids.intersection(identity.ref_id for identity in pending.claim.refs):
            raise ScratchpadError(
                "scratchpad_reference_claimed",
                "Scratchpad reference has a pending claim",
                status_code=409,
            )


def project_pending_chat(
    chat: ChatScratchpadManifest,
    transaction: ScratchClaimTransaction,
) -> ChatScratchpadManifest:
    references = dict(chat.references)
    references.update(transaction.references)
    claims = dict(chat.claims)
    claims[transaction.claim.claim_id] = transaction.claim
    return ChatScratchpadManifest(
        **chat.model_dump(exclude={"references", "claims", "created_at", "updated_at"}),
        references=references,
        claims=claims,
        created_at=transaction.chat_created_at,
        updated_at=max(
            transaction.created_at,
            chat.updated_at if chat.references or chat.claims else transaction.chat_created_at,
        ),
    )


def validate_claim_identity(
    claim: ScratchClaim,
    *,
    draft_id: str,
    refs: list[ScratchRefInput],
    user_message_id: str,
    submission_id: str | None,
) -> None:
    if (
        claim.source_draft_id != draft_id
        or claim.refs != refs
        or claim.user_message_id != user_message_id
        or claim.submission_id != submission_id
    ):
        raise ScratchpadError(
            "scratchpad_claim_conflict",
            "Scratchpad claim idempotency key was reused with different references",
            status_code=409,
        )


def chat_item_matches(current: ScratchChatItem, intended: ScratchChatItem) -> bool:
    """Compare rollback-relevant state while ignoring timestamps."""

    return (
        current.identity() == intended.identity()
        and current.provider_id == intended.provider_id
        and current.display_name == intended.display_name
        and current.target == intended.target
        and current.state == intended.state
        and current.source_draft_id == intended.source_draft_id
        and current.agent_path == intended.agent_path
        and current.message_ids == intended.message_ids
    )
