"""Scratchpad attachments, as an ACP agent receives them.

A native run reads attachments through its file tools from the chat's
Scratchpad inputs folder. An external agent gets the same files: the prompt
names each attachment where the user put it and lists where it is saved, as
T3 Code does (``[Attached file "x" is saved at: /path]``), so the agent reads
it with its own tools; an image also travels as an image block when the agent
accepts images. External resources (a hosted document, say) have no file and
are named only.
"""

from __future__ import annotations

import asyncio
import base64
from collections.abc import Sequence

from acp.helpers import image_block
from acp.schema import ImageContentBlock
from cairnly_sdk.chat.scratchpad import find_scratch_tokens

from local_runtime.scratchpad.schema import ScratchResolvedRef

# Larger images are left to the agent's own reader (it can downscale).
MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024


def _media_type(ref: ScratchResolvedRef) -> str | None:
    return getattr(ref.target, "media_type", None)


def prompt_with_attachments(text: str, refs: Sequence[ScratchResolvedRef]) -> str:
    """The user's words with each attachment named, then where each is saved."""
    if not refs:
        return text
    by_ref = {ref.ref_id: ref for ref in refs}
    named = []
    cursor = 0
    for start, end, identity in find_scratch_tokens(text):
        ref = by_ref.get(identity.ref_id)
        named.append(text[cursor:start])
        named.append(f"[{ref.display_name}]" if ref else text[start:end])
        cursor = end
    named.append(text[cursor:])
    lines = []
    for ref in refs:
        media = _media_type(ref)
        kind = f" ({media})" if media else ""
        if ref.local_path is not None:
            lines.append(f'- "{ref.display_name}"{kind} is saved at: {ref.local_path}')
        else:
            lines.append(f'- "{ref.display_name}"{kind}: an external resource, not a file')
    return "".join(named).rstrip() + "\n\nAttached:\n" + "\n".join(lines)


async def image_blocks(refs: Sequence[ScratchResolvedRef]) -> list[ImageContentBlock]:
    """Image attachments as ACP image blocks, for an agent that accepts images."""
    blocks = []
    for ref in refs:
        media = _media_type(ref)
        path = ref.local_path
        if not media or not media.startswith("image/") or path is None or not path.is_file():
            continue
        if path.stat().st_size > MAX_INLINE_IMAGE_BYTES:
            continue
        data = await asyncio.to_thread(path.read_bytes)
        blocks.append(image_block(base64.b64encode(data).decode("ascii"), media))
    return blocks
