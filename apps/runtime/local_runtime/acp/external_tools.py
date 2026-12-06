"""Cairnly's own tools for an external agent's chat, and the guidance for them.

:class:`CairnlyToolsMixin` gathers them for :class:`~local_runtime.acp.external.ExternalChatAgent`:
inline pages, artifacts and the desktop browser (with the desktop), Cairnly's
skills, Cairnly's question sheet, Cairnly's sub-agent, and the transcript.
"""

from __future__ import annotations

import asyncio
import secrets
from pathlib import Path
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

import structlog
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.context import build_instructions, skills_guidance
from local_runtime.acp.toolkit import BridgeCall, CairnlyToolkit
from local_runtime.acp.cairnly_subagent import (
    SUBAGENT_DESCRIPTION,
    SUBAGENT_INSTRUCTIONS,
    SUBAGENT_TIME_LIMIT_SECONDS,
    SUBAGENT_TOOL,
    CairnlySubAgent,
    subagent_services,
)
from local_runtime.harness.capabilities.artifact.capability import ArtifactsCapability
from local_runtime.harness.capabilities.artifact.render import DesktopArtifactRenderer
from local_runtime.harness.capabilities.inline_html.capability import (
    INLINE_HTML_INSTRUCTIONS,
    InlineHtmlCapability,
)
from local_runtime.harness.capabilities.transcript.capability import TranscriptCapability
from local_runtime.harness.file_paths import FilePathPolicy
from local_runtime.harness.local_files import LocalFiles
from local_runtime.harness.tools.ask_user import QuestionList
from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from local_runtime.settings import data_dir
from local_runtime.skills.bundled import bundled_skill_directories
from local_runtime.skills.toolset import build_skills_toolset, with_install_approval

if TYPE_CHECKING:
    from local_runtime.acp.projection import TurnProjection
    from local_runtime.acp.cairnly_subagent import TurnChannels
    from local_runtime.chat.services import ChatServices

logger = structlog.get_logger(__name__)

# Cairnly's question tool; the sheet draws questions for calls with this name.
ASK_USER_QUESTION = "ask_user_question"
ASK_USER_QUESTION_DESCRIPTION = (
    "Ask the user one or more questions in Cairnly's question sheet and wait for the answers "
    "(one string per question; a multi-select's picks are joined with ', '). Use it when "
    "several approaches are valid, the intent is ambiguous, a risky step needs their "
    "confirmation, or only they know the answer. Give `options` with each question when "
    "you can (the user can still type their own), set `multiple` to allow several picks, "
    "and `recommended` to the option you suggest."
)


def cairnly_skill_directories(workspace_root: Path, data_root: Path | None) -> list[Path]:
    """Cairnly's skill folders, in the workspace registry's order, without `.agents`."""
    global_data = (data_root or data_dir()).resolve()
    candidates = [
        global_data / "skills",
        workspace_root / ".cairnly" / "skills",
        *bundled_skill_directories(),
    ]
    return [path.resolve() for path in candidates if path is not None and path.is_dir()]


class CairnlyToolsMixin:
    """Cairnly's tools for an external agent; mixed into ``ExternalChatAgent``."""

    if TYPE_CHECKING:
        chat_id: str
        workspace_id: str | None
        _services: ChatServices
        _meta_store: Any
        _message_store: Any
        _desktop: Any
        _toolkit: CairnlyToolkit | None
        _tools_offered: bool
        _cairnly_guidance: str
        _cairnly_skills: list[tuple[str, str]]
        _projection: TurnProjection | None
        _turn_channels: TurnChannels | None
        _cairnly_subagent: CairnlySubAgent | None
        _subagent_runs: set[asyncio.Task[str]]

        async def _publish(self, event: dict[str, Any]) -> None: ...

        def _offer_tools(self, toolkit: CairnlyToolkit) -> bool: ...

        async def _subagent_card(
            self, projection: TurnProjection, description: str, prompt: str
        ) -> tuple[str | None, list[dict[str, Any]]]: ...

        async def ask_user(
            self, questions: list[dict[str, Any]], call_id: str
        ) -> list[str] | None: ...

    async def _cairnly_tools(self, workspace_id: str, workspace_root: Path, cwd: Path) -> None:
        """Gather Cairnly's own tools for this chat, offer them, and the guidance for them."""
        toolsets: list[AbstractToolset[Any]] = []
        entered: list[AbstractToolset[Any]] = []
        sections: list[str | None] = []
        desktop = None
        if self._desktop is not None:
            try:
                desktop = await self._desktop.acquire(workspace_id=workspace_id)
            except Exception as error:
                logger.warning("acp_desktop_tools_unavailable", error=describe_exception(error))
        if desktop is not None:
            # Inline pages are drawn by the desktop, so they come with it.
            inline = InlineHtmlCapability(
                renderer=DesktopArtifactRenderer(desktop.toolset), can_see_images=True
            ).get_toolset()
            if inline is not None:
                toolsets.append(inline)
                sections.append(INLINE_HTML_INSTRUCTIONS)
            # Artifacts, as a native run has them with the desktop attached:
            # the user's own, in Cairnly's artifacts folder, viewed by the desktop.
            artifacts = ArtifactsCapability(
                workspace_id=workspace_id,
                chat_id=self.chat_id,
                artifact_store=ArtifactStore(self._meta_store.data_root),
                renderer=DesktopArtifactRenderer(desktop.toolset),
                can_see_images=True,
                external_agent=True,
            )
            if (artifact_tools := artifacts.get_toolset()) is not None:
                toolsets.append(artifact_tools)
                sections.append(artifacts.get_instructions())
            toolsets.append(desktop.toolset)
            entered.append(desktop.toolset)
            sections.append(desktop.instructions)
        # Cairnly's own skills only: the built-in ones and the `.cairnly` folders.
        # Skills in the shared `.agents` folders are the agent's to find, as
        # they are for other agents. (Native Cairnly runs still read both.)
        # Reading every SKILL.md takes tens of milliseconds: off the event loop.
        data_root = self._meta_store.data_root
        skills = await asyncio.to_thread(
            lambda: build_skills_toolset(cairnly_skill_directories(workspace_root, data_root))
        )
        self._cairnly_skills = [
            (skill.name, skill.description) for skill in skills.skills.values()
        ]
        if self._cairnly_skills:
            # find-skills' installer cannot ask through a served call, so it is refused.
            toolsets.append(with_install_approval(skills, interactive=False))
        # Asking the user, for agents without a question tool of their own.
        toolsets.append(self._question_tools())
        # Cairnly's sub-agent, on Cairnly's model: work the agent need not spend its own on.
        toolsets.append(self._subagent_tools())
        sections.append(SUBAGENT_INSTRUCTIONS)
        # The whole conversation, for turns a handover left out (Cairnly's own
        # transcript tools, as a native run has them after a compaction).
        transcript = TranscriptCapability(segments=self._transcript_segments).get_toolset()
        if transcript is not None:
            toolsets.append(transcript)
        self._toolkit = CairnlyToolkit(
            chat_id=self.chat_id,
            toolsets=toolsets,
            entered=entered,
            # An asset source is read like a native run's file tools read it,
            # inside the chat's folder.
            deps=SimpleNamespace(backend=SimpleNamespace(files=LocalFiles(FilePathPolicy(cwd)))),
            on_call=self._on_tool_call,
        )
        self._tools_offered = self._offer_tools(self._toolkit)
        self._cairnly_guidance = (
            build_instructions([*sections, skills_guidance(self._cairnly_skills)])
            if self._tools_offered
            else ""
        )

    def _on_tool_call(self, call: BridgeCall) -> None:
        """A Cairnly tool the agent called: the turn's transcript records it from here."""
        if self._projection is not None:
            self._projection.bridge_started(call)

    def _question_tools(self) -> FunctionToolset[Any]:
        """``ask_user_question``: Cairnly's question sheet."""
        tools = FunctionToolset[Any](id="cairnly-questions")
        agent = self

        @tools.tool_plain(name=ASK_USER_QUESTION, description=ASK_USER_QUESTION_DESCRIPTION)
        async def ask_user_question(questions: QuestionList) -> list[str] | str:
            projection = agent._projection
            if projection is None:
                return "No turn is running, so the user cannot be asked now."
            answers = await agent.ask_user(
                [question.model_dump(exclude_none=True) for question in questions],
                projection.call_id(f"ask:{secrets.token_hex(4)}"),
            )
            if answers is None:
                return "The user dismissed the question without answering. Do not ask it again."
            return answers

        return tools

    def _subagent_tools(self) -> FunctionToolset[Any]:
        """``subagent``: Cairnly's sub-agent on Cairnly's model."""
        tools = FunctionToolset[Any](id="cairnly-subagent")
        agent = self

        @tools.tool_plain(name=SUBAGENT_TOOL, description=SUBAGENT_DESCRIPTION)
        async def subagent(description: str, prompt: str) -> str:
            projection, channels = agent._projection, agent._turn_channels
            if projection is None or channels is None:
                return "No turn is running, so Cairnly's sub-agent cannot start now."
            card, events = await agent._subagent_card(projection, description, prompt)
            for event in events:
                await agent._publish(event)
            parent_call_id = card or projection.call_id(f"subagent:{secrets.token_hex(4)}")
            if agent._cairnly_subagent is None:
                agent._cairnly_subagent = CairnlySubAgent(
                    chat_id=agent.chat_id, services=subagent_services(agent._services)
                )
            # The runtime owns the child: an agent's cancel may never reach a
            # served call (the stdio relay posts each message alone), so it
            # ends with its turn or its time.
            run = asyncio.create_task(
                agent._cairnly_subagent.run_task(
                    description=description,
                    prompt=prompt,
                    channels=channels,
                    parent_call_id=parent_call_id,
                ),
                name=f"acp-cairnly-subagent:{agent.chat_id}",
            )
            agent._subagent_runs.add(run)
            try:
                return await asyncio.wait_for(run, SUBAGENT_TIME_LIMIT_SECONDS)
            except TimeoutError:
                return (
                    f"Stopped: Cairnly's sub-agent did not finish within "
                    f"{max(1, SUBAGENT_TIME_LIMIT_SECONDS // 60)} minutes. Give it a smaller, "
                    "more specific task."
                )
            except asyncio.CancelledError:
                current = asyncio.current_task()
                if current is not None and current.cancelling():
                    raise
                return "Stopped: the turn ended before Cairnly's sub-agent finished."
            except Exception as error:
                logger.warning("acp_cairnly_subagent_failed", error=describe_exception(error))
                return f"Cairnly's sub-agent could not run: {describe_exception(error)}"
            finally:
                agent._subagent_runs.discard(run)

        return tools

    def _stop_subagents(self) -> None:
        for run in list(self._subagent_runs):
            run.cancel()

    async def _transcript_segments(self) -> list[Path]:
        assert self.workspace_id is not None
        return await self._message_store.transcript_files(
            workspace_id=self.workspace_id, chat_id=self.chat_id
        )
