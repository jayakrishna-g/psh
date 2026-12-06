"""Prefix-delta chat-completion bodies shared by the Runtime and llm-proxy.

An agent step re-sends the whole transcript although only the last few
messages are new. The client remembers request bodies the server confirmed it
stored, and sends the next one as an envelope against such a base::

    {"cairnly_delta": {"base": <sha256 of the base body>,
                   "keep": [start, end],
                   "sha256": <sha256 of the full body>,
                   "keys": [<the full body's top-level keys, in order>],
                   "messages": <the full body's messages[:start] + messages[end:]>},
     <each other top-level field whose value differs from the base's>}

The full messages are ``messages[:start] + base.messages[start:end] +
messages[start:]``: ``start`` is 0, or 1 when only the system message changed.
Fields missing from the envelope come from the base, so tools are not re-sent.
An envelope has no top-level ``messages``, so a server without delta support
rejects it as an invalid request instead of answering a truncated transcript.

Which bodies the server keeps is versioned separately from the envelope. With
``v1`` the client asks (``base``) and the server keeps the newest few per user.
With cache ``v2`` the server keeps every large body without being asked, one
per conversation (:func:`conversation_slot`), so parallel conversations stop
evicting each other; the client builds only on its conversation's latest base.

Rebuilding serializes like the OpenAI SDK and HTTPX do (compact separators,
non-ASCII kept), and the client only sends a delta when that serialization
reproduces its body exactly. The server checks ``sha256`` before using it.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any

# Request: "v1" for an envelope, "base" for a full body to keep as a base.
# Response: the advertised capability, or "disabled".
DELTA_HEADER = "X-Cairnly-Request-Delta"
# Response (2xx): the sha256 of the full body the server stored as a base.
DELTA_BASE_HEADER = "X-Cairnly-Request-Delta-Base"
DELTA_VERSION = "v1"
DELTA_STORE = "base"
DELTA_ENVELOPE_KEY = "cairnly_delta"
# 409 error types; the client resends the full body for either.
DELTA_BASE_MISSING = "delta_base_missing"
DELTA_INVALID = "delta_invalid"
# Response: advertise conversation-cache support. Request: explicitly declare
# that this request uses conversation-based selection (omit for legacy selection).
# Separate from the v1 envelope capability,
# because v1 clients reject unknown fields in that header.
DELTA_CACHE_HEADER = "X-Cairnly-Request-Delta-Cache"
DELTA_CACHE_VERSION = "v2"
# Request: an opaque id of the conversation a body belongs to. Without it the
# proxy parses the body and uses its first non-system message. A cache-v2
# Runtime always sends it: sha256(chat_id)[:32] for a chat's own requests (a
# stable, linkable pseudonym rather than a random nonce), else the
# first-message slot. Account for that when configuring request logs; delta
# metrics never label it.
DELTA_CONVERSATION_HEADER = "X-Cairnly-Conversation"
# Smaller bodies upload quickly anyway and are not kept.
DELTA_MIN_BODY_BYTES = 32 * 1024
_NOT_CONVERSATION = frozenset({"system", "developer"})

_SHA256 = re.compile(r"[0-9a-f]{64}")


class DeltaError(ValueError):
    """The envelope is malformed or does not rebuild the promised body."""


def canonical_json(value: Any) -> bytes:
    """The OpenAI SDK's (and HTTPX's) request-body serialization."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()


def body_sha256(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


@dataclass(frozen=True, slots=True)
class BodyShape:
    """Digests of one body's parts: enough to plan a delta without keeping it."""

    sha256: str
    size: int
    keys: tuple[str, ...]
    # Top-level fields other than messages: key -> (digest, encoded size).
    fields: dict[str, tuple[bytes, int]]
    messages: tuple[bytes, ...]
    message_sizes: tuple[int, ...]


def conversation_slot(messages: Any, conversation: str | None = None) -> str | None:
    """The slot a body's base is kept in under cache v2, or None if it has none.

    A client-sent conversation id names the slot. Otherwise the first message
    that is not a system (or developer) message does: every later request of
    the conversation starts with it, because history rewrites (dropping
    thinking, stripping images) touch later messages, and a changed system
    prompt is not part of it. A compaction that replaces it starts a new slot.
    """
    if conversation and conversation.strip():
        material = b"id:" + conversation.strip().encode()
    else:
        if not isinstance(messages, list):
            return None
        first = next(
            (
                message
                for message in messages
                if not (isinstance(message, dict) and message.get("role") in _NOT_CONVERSATION)
            ),
            None,
        )
        if first is None:
            return None
        try:
            material = b"message:" + canonical_json(first)
        except (TypeError, ValueError):
            return None
    return hashlib.sha256(material).hexdigest()[:32]


def describe_body(body: bytes) -> tuple[BodyShape, dict[str, Any]] | None:
    """Return the body's shape and parsed object, or None if it cannot be a delta.

    Only a JSON object with a ``messages`` list, serialized exactly as
    :func:`canonical_json` would, qualifies: the server rebuilds with that
    serialization, so any other spelling could never match its hash.
    """
    try:
        value = json.loads(body)
    except ValueError:
        return None
    if (
        not isinstance(value, dict)
        or not isinstance(value.get("messages"), list)
        or DELTA_ENVELOPE_KEY in value
    ):
        return None
    try:
        parts: list[bytes] = []
        fields: dict[str, tuple[bytes, int]] = {}
        digests: list[bytes] = []
        sizes: list[int] = []
        for key, item in value.items():
            if key == "messages":
                encoded_messages = [canonical_json(message) for message in item]
                digests = [hashlib.sha256(message).digest() for message in encoded_messages]
                sizes = [len(message) for message in encoded_messages]
                encoded = b"[" + b",".join(encoded_messages) + b"]"
            else:
                encoded = canonical_json(item)
                fields[key] = (hashlib.sha256(encoded).digest(), len(encoded))
            parts.append(canonical_json(key) + b":" + encoded)
    except (TypeError, ValueError):
        return None
    if b"{" + b",".join(parts) + b"}" != body:
        return None
    shape = BodyShape(
        sha256=body_sha256(body),
        size=len(body),
        keys=tuple(value),
        fields=fields,
        messages=tuple(digests),
        message_sizes=tuple(sizes),
    )
    return shape, value


def _common_prefix(left: tuple[bytes, ...], right: tuple[bytes, ...], start: int) -> int:
    end = start
    for a, b in zip(left[start:], right[start:], strict=False):
        if a != b:
            break
        end += 1
    return end


def plan_delta(shape: BodyShape, base: BodyShape) -> tuple[tuple[int, int], int]:
    """The ``keep`` range to reuse from ``base`` and the bytes it saves."""
    end = _common_prefix(shape.messages, base.messages, 0)
    keep = (0, end)
    if end == 0 and shape.messages and base.messages:
        # Only the system message changed: replace it, keep the rest.
        changed_head = (1, _common_prefix(shape.messages, base.messages, 1))
        if changed_head[1] > 1:
            keep = changed_head
    saved = sum(shape.message_sizes[keep[0] : keep[1]])
    for key, (digest, size) in shape.fields.items():
        if base.fields.get(key, (None, 0))[0] == digest:
            saved += size
    return keep, saved


def encode_delta(value: dict[str, Any], shape: BodyShape, base: BodyShape) -> bytes:
    """The envelope that rebuilds ``value`` (described by ``shape``) from ``base``."""
    (start, end), _ = plan_delta(shape, base)
    messages = value["messages"]
    envelope: dict[str, Any] = {
        DELTA_ENVELOPE_KEY: {
            "base": base.sha256,
            "keep": [start, end],
            "sha256": shape.sha256,
            "keys": list(shape.keys),
            "messages": messages[:start] + messages[end:],
        },
    }
    for key, (digest, _) in shape.fields.items():
        if base.fields.get(key, (None, 0))[0] != digest:
            envelope[key] = value[key]
    return canonical_json(envelope)


def parse_envelope(body: bytes) -> tuple[str, dict[str, Any]]:
    """Validate an envelope's structure; return its base hash and the parsed object."""
    try:
        envelope = json.loads(body)
    except ValueError as error:
        raise DeltaError("Delta body is not JSON.") from error
    if not isinstance(envelope, dict):
        raise DeltaError("Delta body is not an object.")
    meta = envelope.get(DELTA_ENVELOPE_KEY)
    if not isinstance(meta, dict) or set(meta) != {"base", "keep", "sha256", "keys", "messages"}:
        raise DeltaError("Delta description is malformed.")
    base, keep, digest, keys = meta["base"], meta["keep"], meta["sha256"], meta["keys"]
    if not (isinstance(base, str) and _SHA256.fullmatch(base)) or not (
        isinstance(digest, str) and _SHA256.fullmatch(digest)
    ):
        raise DeltaError("Delta hashes are malformed.")
    if (
        not isinstance(keep, list)
        or len(keep) != 2
        or not all(type(bound) is int for bound in keep)
        or not 0 <= keep[0] <= keep[1]
    ):
        raise DeltaError("Delta keep range is malformed.")
    if (
        not isinstance(keys, list)
        or not all(isinstance(key, str) for key in keys)
        or len(set(keys)) != len(keys)
        or "messages" not in keys
        or DELTA_ENVELOPE_KEY in keys
    ):
        raise DeltaError("Delta key list is malformed.")
    if not isinstance(meta["messages"], list):
        raise DeltaError("Delta messages are malformed.")
    if "messages" in envelope or any(
        key != DELTA_ENVELOPE_KEY and key not in keys for key in envelope
    ):
        raise DeltaError("Delta carries a field outside its key list.")
    if len(meta["messages"]) < keep[0]:
        raise DeltaError("Delta replaces more messages than it carries.")
    return base, envelope


def apply_delta(base_body: bytes, envelope: dict[str, Any]) -> bytes:
    """Rebuild the full body from a stored base and a parsed envelope."""
    meta = envelope[DELTA_ENVELOPE_KEY]
    try:
        base = json.loads(base_body)
    except ValueError as error:
        raise DeltaError("Stored base is not JSON.") from error
    if not isinstance(base, dict) or not isinstance(base.get("messages"), list):
        raise DeltaError("Stored base has no messages.")
    start, end = meta["keep"]
    if end > len(base["messages"]):
        raise DeltaError("Delta keeps more messages than the base has.")
    suffix = meta["messages"]
    rebuilt: dict[str, Any] = {}
    for key in meta["keys"]:
        if key == "messages":
            rebuilt[key] = suffix[:start] + base["messages"][start:end] + suffix[start:]
        elif key in envelope:
            rebuilt[key] = envelope[key]
        elif key in base:
            rebuilt[key] = base[key]
        else:
            raise DeltaError("Delta inherits a field the base does not have.")
    try:
        body = canonical_json(rebuilt)
    except (TypeError, ValueError) as error:
        raise DeltaError("Rebuilt body is not serializable.") from error
    if body_sha256(body) != meta["sha256"]:
        raise DeltaError("Rebuilt body does not match its hash.")
    return body
