"""System-prompt loading + composition for the local agent.

Templates live under ``agent/prompts/`` and are rendered with Jinja2:

- ``system.md.j2`` — agent identity (always rendered first)
- ``modes/<mode>.md.j2`` — per-mode behavior framing (rendered second)

The composer joins those two with the workspace's environment block, active
plan, user project files (Agents.md / CLAUDE.md), and optional SDK instructions
— in that order:

    §1   Agent identity (system.md.j2)
    §1.5 Mode framing  (modes/<mode>.md.j2)
    §2   Environment context
    §3   Active plan
    §4   User AGENTS.md + .cairnly/Agents.md + CLAUDE.md
    §5   Optional SDK instructions

Capability-owned context is intentionally not baked into this string.
Memory, Console, Scratchpad, and provider capabilities contribute their own
instructions so those instructions stay synchronized with their actual tools
and per-request runtime state.

The model does not see §1–§5 in one piece. §1–§1.5 (the head) come first, then
the capabilities' and toolsets' guidance, then §2–§5 (the tail): the tail
changes with the workspace, the plan and the user's files, and anything that
changes sits where it invalidates the least of the provider's prompt cache.
``SystemPromptParts`` carries the split and ``ChatContextLast`` keeps the order.

`StrictUndefined` is used so a typo in a template variable surfaces as a
loud build-time error rather than a silently-empty section.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, replace
from functools import lru_cache
from pathlib import Path
from typing import Any

from jinja2 import (
    Environment,
    FileSystemLoader,
    StrictUndefined,
    TemplateNotFound,
    select_autoescape,
)
from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import InstructionPart
from pydantic_ai.models import ModelRequestContext

_PROMPTS_DIR = Path(__file__).parent

#: The tail's name among the agent's instructions, which makes its id
#: ``agent:chat_context``.
CHAT_CONTEXT_PART = "chat_context"
#: ``ScratchpadCapability``'s id: its block names this chat's own folders.
SCRATCHPAD_CAPABILITY_ID = "scratchpad"
_CHAT_SPECIFIC_PARTS = frozenset({f"agent:{CHAT_CONTEXT_PART}", f"capability:{SCRATCHPAD_CAPABILITY_ID}"})


@lru_cache(maxsize=1)
def _env() -> Environment:
    return Environment(
        loader=FileSystemLoader(str(_PROMPTS_DIR)),
        undefined=StrictUndefined,
        autoescape=select_autoescape(disabled_extensions=("md", "j2")),
        keep_trailing_newline=False,
        trim_blocks=True,
        lstrip_blocks=True,
    )


def render_identity_prompt(**ctx: object) -> str:
    """Render the agent-identity template (``system.md.j2``)."""
    return _env().get_template("system.md.j2").render(**ctx).strip()


def render_mode_prompt(mode: str, **ctx: object) -> str | None:
    """Render the mode-specific template, or return ``None`` if absent."""
    template_name = f"modes/{mode}.md.j2"
    try:
        template = _env().get_template(template_name)
    except TemplateNotFound:
        return None
    rendered = template.render(**ctx).strip()
    return rendered or None


@dataclass(frozen=True)
class SystemPromptParts:
    """The system prompt, split by how often each half changes.

    ``head`` is the agent identity and mode framing: the same for every chat in
    a mode. ``tail`` is what differs per chat or changes over a chat's life: the
    environment, the active plan, the user's workspace instructions, the SDK's
    instructions, where the transcript lives.

    A provider's prefix cache reuses a prompt up to its first changed token, so
    anything volatile that comes early makes everything after it a miss. The
    model is therefore given ``head``, then everything every chat shares (the
    capabilities' guidance, the subagents, the skills list:
    the bulk of the prompt), and only then ``tail`` and the scratchpad block.
    pydantic-ai alone would not put them there: it sends static instructions,
    then callable ones, then toolset instructions, which would leave ``tail``
    ahead of the skills list. ``tail`` goes in as a named part
    (``as_agent_instructions``) and ``ChatContextLast`` moves it, with the
    scratchpad block, to the end of every request; a test pins that.
    """

    head: str
    tail: str

    def __str__(self) -> str:
        """The whole prompt as one string: head, then tail."""
        return "\n\n".join(part for part in (self.head, self.tail) if part)

    def as_agent_instructions(self) -> list[str | InstructionPart]:
        """What to give ``Agent(instructions=...)``, alongside ``ChatContextLast``.

        The head ends with a newline: pydantic-ai joins it to the capabilities'
        sections with a single one, and a section needs a blank line before it.
        The tail is a named, dynamic part, so ``ChatContextLast`` can find it
        and a provider caching the static prefix leaves it out.
        """
        head = f"{self.head}\n"
        if not self.tail:
            return [head]
        return [head, InstructionPart(content=self.tail, name=CHAT_CONTEXT_PART, dynamic=True)]


def chat_context_last(parts: Sequence[InstructionPart]) -> list[InstructionPart]:
    """``parts`` with the ones that differ per chat moved to the end, both groups in order."""
    specific = [part for part in parts if part.id is not None and str(part.id) in _CHAT_SPECIFIC_PARTS]
    return [*(part for part in parts if part not in specific), *specific]


class ChatContextLast(AbstractCapability[Any]):
    """Sends the system prompt's per-chat parts after everything chats share.

    Those are the tail (environment, active plan, workspace instructions) and
    the scratchpad block, which names the chat's own folders. Anywhere earlier,
    a new chat reuses the provider's cached prefix only up to them, and pays
    again for the subagents and the skills list behind them.
    """

    async def before_model_request(
        self, ctx: RunContext[Any], request_context: ModelRequestContext
    ) -> ModelRequestContext:
        parameters = request_context.model_request_parameters
        if parameters.instruction_parts:
            request_context.model_request_parameters = replace(
                parameters, instruction_parts=chat_context_last(parameters.instruction_parts)
            )
        return request_context


def compose_system_prompt_parts(
    *,
    identity: str,
    mode_prompt: str | None,
    environment: str,
    active_plan: str | None,
    agents_md: str | None,
    plan_accepted: bool = False,
    extra_sections: list[str] | None = None,
) -> SystemPromptParts:
    """Split the named sections into the stable head and the volatile tail.

    Head: §1 Agent identity, §1.5 Mode framing.
    Tail: §2 Environment, §3 Active plan (if one is bound to this chat),
    §4 User workspace instructions, §5 Optional SDK instructions.

    ``plan_accepted`` selects the active-plan framing: when the plan has been
    accepted (the chat is in a mutating mode), the header tells the model that
    implementation is already underway so it continues rather than restarting.

    Capability guidance is contributed separately by each capability.
    """
    head: list[str] = [identity]
    if mode_prompt:
        head.append(mode_prompt)
    tail: list[str] = [environment]
    if active_plan:
        if plan_accepted:
            header = (
                "Active plan for this chat. The user reviewed and accepted it, "
                "and implementation is already underway — continue from where "
                "the conversation left off rather than restarting or "
                "re-explaining the plan. Treat it as the canonical spec; if "
                "something forces a deviation, flag it instead of silently "
                "changing course."
            )
        else:
            header = (
                "Active plan for this chat. It's been drafted and is under "
                "review — it may still change. Treat it as the current working "
                "spec for the task."
            )
        tail.append(header + "\n\n" + active_plan)
    if agents_md:
        tail.append(agents_md)
    if extra_sections:
        tail.extend(extra_sections)
    return SystemPromptParts(head=_join(head), tail=_join(tail))


def compose_system_prompt(
    *,
    identity: str,
    mode_prompt: str | None,
    environment: str,
    active_plan: str | None,
    agents_md: str | None,
    plan_accepted: bool = False,
    extra_sections: list[str] | None = None,
) -> str:
    """The named sections joined in the canonical order, as one string:
    identity, mode framing, environment, active plan, workspace instructions,
    SDK instructions. See ``compose_system_prompt_parts`` for the split the
    chat agent uses."""
    return str(
        compose_system_prompt_parts(
            identity=identity,
            mode_prompt=mode_prompt,
            environment=environment,
            active_plan=active_plan,
            agents_md=agents_md,
            plan_accepted=plan_accepted,
            extra_sections=extra_sections,
        )
    )


def _join(sections: list[str]) -> str:
    return "\n\n".join(s.strip() for s in sections if s and s.strip())
