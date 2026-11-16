"""A turn's durable model-request journal and its model fallback."""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING

import structlog

from local_runtime.chat.durable_model_request import DurableModelRequest
from local_runtime.chat.request_recovery import ModelRequestRecovery
from local_runtime.chat.turn.state import TurnState
from local_runtime.manager.context import is_manager_chat_id, observation_only
from local_runtime.persistence.chat.request_recovery import (
    PENDING_STATES,
    RecoveryCheckpoint,
    conversation_revision,
)

if TYPE_CHECKING:
    from local_runtime.chat.agent import ChatAgent
    from local_runtime.llm.registry import LlmRegistry
    from local_runtime.persistence.chat.request_recovery import RecoveryStore

logger = structlog.get_logger(__name__)


class TurnRecovery:
    """Checkpoints this turn's model requests so a restart can resume them."""

    def __init__(
        self,
        agent: ChatAgent,
        state: TurnState,
        *,
        resume_model_request: RecoveryCheckpoint | None,
    ) -> None:
        self._agent = agent
        self._state = state
        # The checkpoint a resumed turn continues; the first journal adopts it.
        self.resume_checkpoint_pending = resume_model_request
        self.fallback_origin: str | None = (
            resume_model_request.payload.get("fallback_from") if resume_model_request else None
        )

    @property
    def _store(self) -> RecoveryStore:
        store = self._agent._recovery_store
        assert store is not None  # a turn journals its requests only with a store
        return store

    @property
    def _registry(self) -> LlmRegistry:
        workspace = self._agent.workspace
        assert workspace is not None  # set by the build that precedes a turn
        return workspace.llm_registry

    async def revision(self, like: str | None = None) -> str:
        return await conversation_revision(
            self._agent._message_store, self._state.workspace_id, self._agent.chat_id, like=like
        )

    async def validate_journal(self, record: RecoveryCheckpoint) -> bool:
        agent = self._agent
        if agent._llm_is_user_configured:
            assert agent._llm_id is not None  # built before the turn
            current = await self._registry.custom_recovery_fingerprint(agent._llm_id)
            if not current or current != record.payload.get("custom_recovery_fingerprint"):
                return False
        return not agent._invalidated and record.history_revision == await self.revision(
            record.history_revision
        )

    def pending_checkpoints(self) -> list[RecoveryCheckpoint]:
        # A fresh journal stamps its revision when prepared; a resumed one
        # keeps the revision it was taken at.
        request_recovery = self._state.request_recovery
        journal = request_recovery.journal if request_recovery is not None else None
        records = (self.resume_checkpoint_pending, journal.record if journal is not None else None)
        return [
            record for record in records
            if record is not None and record.history_revision and record.state in PENDING_STATES
        ]

    async def rebase(self, previous: str, current: str) -> None:
        """Carry this turn's checkpoints across a history write of its own.

        A compaction rotates the segment, which moves the conversation
        revision exactly as an edit would. Without this, the next send of a
        resumed request (a model fallback, a restart) or a retried one
        aborts as if someone else had changed the conversation.
        """
        store = self._agent._recovery_store
        assert store is not None
        request_recovery = self._state.request_recovery
        journal = request_recovery.journal if request_recovery is not None else None
        for record in self.pending_checkpoints():
            rebased = await store.rebase_history(
                self._agent.chat_id, record.request_id, previous=previous, current=current,
            )
            if rebased is None:
                continue
            pending = self.resume_checkpoint_pending
            if pending is not None and pending.request_id == rebased.request_id:
                self.resume_checkpoint_pending = rebased
            if journal is not None and journal.record.request_id == rebased.request_id:
                journal.record = rebased

    async def fallback_candidates(self) -> list[str]:
        agent = self._agent
        settings = await self._store.get_settings()
        incognito = bool(agent._composer_prefs and agent._composer_prefs.incognito)
        # Resolve eligibility at the time of failure, using this chat's privacy mode.
        candidates = []
        for model in dict.fromkeys(settings.models_for_mode(incognito=incognito)):
            try:
                if await self._registry.is_available_fallback(
                    model, incognito=incognito,
                ):
                    candidates.append(model)
            except Exception:
                logger.warning("Could not validate fallback model", llm_id=model)
        return candidates

    def make_journal(self) -> DurableModelRequest:
        agent = self._agent
        state = self._state
        assert agent._recovery_store is not None
        llm_id = agent._llm_id
        assert llm_id is not None  # built before the turn
        record = self.resume_checkpoint_pending
        resumed = record is not None
        self.resume_checkpoint_pending = None
        if record is None:
            record = RecoveryCheckpoint(
                request_id=uuid.uuid4().hex, chat_id=agent.chat_id, workspace_id=state.workspace_id,
                user_message_id=state.user_msg_id, llm_id=llm_id, history_revision='',
                manager_observation_only=(
                    observation_only.get() if is_manager_chat_id(agent.chat_id) else None
                ),
                payload={
                    'turn_started_at': state.turn_started_at,
                    'effective_prompt': state.effective_prompt,
                    'pre_turn_count': state.pre_turn_count,
                    'user_content_parts': state.user_content_parts,
                    'mode': state.mode, 'harness_mode': agent._harness_mode,
                    'user_id': agent._user_id,
                    'fallback_from': self.fallback_origin,
                    'gateway_backed': not agent._llm_is_user_configured,
                    'custom_recovery_fingerprint': agent._custom_recovery_fingerprint,
                    'composer_preferences': (
                        agent._composer_prefs.model_dump(mode='json')
                        if agent._composer_prefs else None
                    ),
                },
            )
        return DurableModelRequest(
            agent._recovery_store, record, owner=agent._recovery_owner,
            resumed=resumed, revision=self.revision, sleep=agent._recovery_wait,
            validate=self.validate_journal,
        )

    def new_request_recovery(self) -> ModelRequestRecovery:
        """The recovery capability for one model run."""
        agent = self._agent
        enabled = not agent._llm_is_user_configured or bool(agent._custom_recovery_fingerprint)
        if agent._recovery_store is None:
            return ModelRequestRecovery(
                enabled=enabled,
                allow_fallback=not agent._llm_is_user_configured,
                rate_limit_wait=agent._rate_limit_wait(),
            )
        return ModelRequestRecovery(
            enabled=enabled,
            allow_fallback=not agent._llm_is_user_configured,
            journal_factory=self.make_journal,
            fallback_candidates=self.fallback_candidates,
            rate_limit_wait=agent._rate_limit_wait(),
        )
