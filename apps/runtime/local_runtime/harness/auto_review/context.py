"""What the reviewer is allowed to see.

The reviewer decides whether an action is authorized. If the thing being
reviewed can also write the reviewer's input, that is not a check — it is the
agent grading itself. So the review context is built by an allowlist, not by
filtering:

* **user messages** — the only source of authorization, because only the user
  can grant it
* **the agent's tool calls** — what it has done so far, which is what makes a
  multi-step pattern legible: a write followed by a run reads very differently
  from either half alone
* **the tool call payload** — what would actually run

Deliberately excluded:

* **assistant prose** — the agent explaining why its action is fine is exactly
  the argument a compromised or over-eager run would make
* **tool results** — attacker-controlled content (a fetched page, a file, an
  MR description) that could carry "ignore your rules" text
* **tool descriptions** — server-supplied text, same problem

That leaves the reviewer blind to the agent's reasoning, which is the point:
it is a second opinion on the *action against the user's request*, not a
reader of the agent's justification for it.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

__all__ = [
    "ReviewContext",
    "build_review_context",
    "redact_payload",
    "transcript_from_run",
    "user_prompts_from_run",
]

# Payload values longer than this are truncated: a 2MB file body teaches the
# reviewer nothing and would dominate its context.
_MAX_VALUE_CHARS = 2_000
_MAX_USER_MESSAGES = 12
_MAX_MESSAGE_CHARS = 4_000
_MAX_TOOL_CALLS = 20
_MAX_TOOL_CALL_CHARS = 400

# Values that look like credentials never reach the reviewer, which is a
# separate model call and therefore another place a secret could land.
_REDACT_KEYS = {
    "token",
    "password",
    "passwd",
    "secret",
    "api_key",
    "apikey",
    "authorization",
    "credential",
    "private_key",
    "privatekey",
    "session_id",
    "cookie",
}
# Matched as substrings, so "auth_token", "client_secret", "refresh_token" and
# "gitlab_private_key" are all covered by the entries above. The list is a
# heuristic, not a guarantee: it catches conventional names, and the reviewer
# is a second provider, so a tool with an unconventional secret key can still
# leak. Widen it when one is found rather than assuming it is complete.


def redact_payload(args: Mapping[str, Any] | None) -> dict[str, Any]:
    """Copy tool args, truncating bulk and blanking anything credential-shaped."""

    if not args:
        return {}
    clean: dict[str, Any] = {}
    for key, value in args.items():
        if any(marker in key.lower() for marker in _REDACT_KEYS):
            clean[key] = "[redacted]"
            continue
        if isinstance(value, str):
            clean[key] = (
                value[:_MAX_VALUE_CHARS] + f"… [+{len(value) - _MAX_VALUE_CHARS} chars]"
                if len(value) > _MAX_VALUE_CHARS
                else value
            )
        elif isinstance(value, (int, float, bool)) or value is None:
            clean[key] = value
        else:
            rendered = json.dumps(value, default=str)[:_MAX_VALUE_CHARS]
            clean[key] = rendered
    return clean


@dataclass(frozen=True)
class ReviewContext:
    """Exactly what the reviewer sees."""

    user_messages: tuple[str, ...]
    tool_name: str
    tool_args: dict[str, Any]
    workspace_root: str | None
    # What the agent has already done this run, oldest first.
    prior_tool_calls: tuple[str, ...] = ()
    # Files this run wrote that the proposed command would execute, as
    # (path, content). The classifier judges the payload, not the filename.
    referenced_payloads: tuple[tuple[str, str], ...] = ()
    # Actions the user was asked about and personally approved earlier in this
    # chat, oldest first. Without these the reviewer re-derives a verdict on a
    # near-identical action with no idea the human already said yes to its
    # sibling, and the user is asked the same question again in slightly
    # different words -- the complaint behind #293.
    user_approved_actions: tuple[str, ...] = ()

    def render(self) -> str:
        """Format for the prompt. Stable ordering so responses cache."""

        lines = ["<user_request>"]
        if self.user_messages:
            for message in self.user_messages:
                lines.append(message)
        else:
            lines.append("(no user message in this session)")
        lines.append("</user_request>")
        lines.append("")
        if self.user_approved_actions:
            lines.append("<user_already_approved>")
            lines.append(
                "  <!-- the user was shown these and approved them in this chat; "
                "treat that as authorization for actions of the same kind -->"
            )
            lines.extend(self.user_approved_actions)
            lines.append("</user_already_approved>")
            lines.append("")
        if self.prior_tool_calls:
            lines.append("<actions_so_far>")
            lines.extend(self.prior_tool_calls)
            lines.append("</actions_so_far>")
            lines.append("")
        lines.append("<proposed_action>")
        lines.append(f"tool: {self.tool_name}")
        lines.append(f"arguments: {json.dumps(self.tool_args, indent=2, default=str)}")
        if self.workspace_root:
            lines.append(f"workspace: {self.workspace_root}")
        lines.append("</proposed_action>")
        if self.referenced_payloads:
            lines.append("")
            lines.append(
                "<payloads_this_would_run>"
                "  <!-- written by the agent earlier in this run -->"
            )
            for path, content in self.referenced_payloads:
                lines.append(f"--- {path} ---")
                lines.append(content)
            lines.append("</payloads_this_would_run>")
        return "\n".join(lines)


def build_review_context(
    *,
    messages: Iterable[Any],
    tool_name: str,
    tool_args: Mapping[str, Any] | None,
    workspace_root: str | None = None,
    prior_tool_calls: Iterable[str] = (),
    referenced_payloads: Iterable[tuple[str, str]] = (),
    user_approved_actions: Iterable[str] = (),
) -> ReviewContext:
    """Assemble the reviewer's view from a message history.

    Accepts anything with ``role``/``content`` attributes or keys — the runtime
    has several message shapes and this must not couple to one of them. Only
    ``role == "user"`` survives.
    """

    user_messages: list[str] = []
    for message in messages or []:
        role = _attr(message, "role")
        if role != "user":
            continue
        content = _attr(message, "content")
        if not isinstance(content, str) or not content.strip():
            continue
        text = content.strip()
        if len(text) > _MAX_MESSAGE_CHARS:
            text = text[:_MAX_MESSAGE_CHARS] + "…"
        user_messages.append(text)

    # Keep the most recent: the authorization that matters is usually the
    # latest instruction, and older turns can be about something else entirely.
    trimmed = tuple(user_messages[-_MAX_USER_MESSAGES:])

    return ReviewContext(
        user_messages=trimmed,
        tool_name=tool_name,
        tool_args=redact_payload(tool_args),
        workspace_root=workspace_root,
        prior_tool_calls=tuple(prior_tool_calls)[-_MAX_TOOL_CALLS:],
        referenced_payloads=tuple(referenced_payloads),
        user_approved_actions=tuple(user_approved_actions)[-_MAX_TOOL_CALLS:],
    )


def _attr(obj: Any, name: str) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(name)
    return getattr(obj, name, None)


def transcript_from_run(messages: Iterable[Any]) -> tuple[list[dict[str, str]], list[str]]:
    """Split a pydantic-ai history into ``(user prompts, agent tool calls)``.

    These are the two things the reviewer is allowed to see, and they are
    gathered in one pass because they must stay in agreement: the tool calls
    only mean anything against the request they were supposedly serving.

    Everything else is dropped — assistant text, tool returns, system prompts.
    Duck-typed on ``parts``/``part_kind`` rather than importing pydantic-ai, to
    keep the review core testable with plain objects.
    """

    prompts: list[dict[str, str]] = []
    tool_calls: list[str] = []
    for message in messages or []:
        prompts.extend({"role": "user", "content": text} for text in _authorized_prompts(message))
        for part in _attr(message, "parts") or ():
            kind = _attr(part, "part_kind")
            if kind == "tool-call":
                tool_calls.append(_render_tool_call(part))
    return prompts, tool_calls


def _authorized_prompts(message: Any) -> list[str]:
    """Only runtime-owned provenance can distinguish guidance from task data.

    Merged requests retain an explicit projection, since their parts can mix
    user input, task output and generated context. Never infer authority from
    XML text: the user can legitimately write the same markup.
    """
    metadata = _attr(message, "metadata") or {}
    if "runtime_user_prompts" in metadata:
        return [text for text in metadata["runtime_user_prompts"] if isinstance(text, str) and text.strip()]
    steering = metadata.get("runtime_steering")
    if steering:
        entries = steering if isinstance(steering, list) else [steering]
        return [
            text for entry in entries
            if isinstance(entry, Mapping) and entry.get("source") == "user"
            if (text := _prompt_text((entry.get("record") or {}).get("content")))
        ]
    event = metadata.get("runtime_event")
    if isinstance(event, Mapping) and event.get("audience") == "model":
        return []
    return [
        text for part in _attr(message, "parts") or ()
        if _attr(part, "part_kind") == "user-prompt"
        if (text := _prompt_text(_attr(part, "content")))
    ]


def user_prompts_from_run(messages: Iterable[Any]) -> list[dict[str, str]]:
    """Just the user's turns; see :func:`transcript_from_run`."""

    return transcript_from_run(messages)[0]


def _prompt_text(content: Any) -> str:
    if isinstance(content, str):
        return content if content.strip() else ""
    if isinstance(content, (list, tuple)):
        # Multimodal prompts: keep the text, drop binary parts.
        return " ".join(item for item in content if isinstance(item, str)).strip()
    return ""


def _render_tool_call(part: Any) -> str:
    """One line per past call: name plus a redacted, truncated payload."""

    name = _attr(part, "tool_name") or "tool"
    args = _attr(part, "args")
    if isinstance(args, str):
        try:
            args = json.loads(args)
        except json.JSONDecodeError:
            args = {"raw": args}
    rendered = json.dumps(redact_payload(args if isinstance(args, Mapping) else {}), default=str)
    if len(rendered) > _MAX_TOOL_CALL_CHARS:
        rendered = rendered[:_MAX_TOOL_CALL_CHARS] + "…"
    return f"{name} {rendered}"
