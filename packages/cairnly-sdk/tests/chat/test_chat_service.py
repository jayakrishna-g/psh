"""Tests for ChatService branching, variants, history, and fork operations.

Uses MemoryChatStore (no database) so tests run instantly.
Each test scenario is self-contained.  To add new scenarios, follow the
pattern: create chat → add messages → assert structure.

Scenario index:
  - test_create_chat_*           : Chat creation basics
  - test_append_*                : Normal conversation flow
  - test_edit_*                  : Edit (new user message under different parent)
  - test_regenerate_*            : Regenerate (new assistant under same user)
  - test_variants_*              : Variant listing and selection
  - test_history_*               : Active-path history queries
  - test_fork_*                  : Chat forking
"""

from __future__ import annotations

import pytest

from cairnly_sdk.chat.service import ChatDomainError, ChatService

from .memory_store import MemoryChatStore

USER = "user-1"


@pytest.fixture
def store() -> MemoryChatStore:
    return MemoryChatStore()


@pytest.fixture
def service(store: MemoryChatStore) -> ChatService:
    return ChatService(store)


class FakeFeedbackScoreWriter:
    def __init__(self) -> None:
        self.calls = []

    async def write_message_feedback_score(self, feedback, message) -> None:
        self.calls.append((feedback, message))


# ===================================================================
# Feedback
# ===================================================================


class TestMessageFeedback:
    async def test_persists_assistant_feedback_with_trace_metadata(
        self,
        store: MemoryChatStore,
    ):
        scorer = FakeFeedbackScoreWriter()
        service = ChatService(store, feedback_score_writer=scorer)
        chat = await service.create_chat(USER)
        user_msg = await service.create_message(chat.chat_id, USER, role="user", content="Q")
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
            parent_message_id=user_msg.message_id,
            metadata={"langfuse_trace_id": "a" * 32, "litellm_trace_id": "b" * 32},
            service_name="chat_service",
            model_name="gpt-test",
        )

        feedback = await service.submit_message_feedback(
            chat.chat_id,
            USER,
            assistant.message_id,
            rating="down",
            reason="incorrect_or_incomplete",
            original_feedback="This mentions harshp@example.com",
            surface="web",
            feedback_source="message_actions",
            metadata={"content_length": 12, "raw_response": "must not persist"},
        )

        assert feedback.rating == "down"
        assert feedback.reason == "incorrect_or_incomplete"
        assert feedback.original_feedback == "This mentions harshp@example.com"
        assert feedback.feedback_language == "en"
        assert feedback.translation_status == "not_needed"
        assert feedback.pii_redaction_status == "redacted"
        assert feedback.langfuse_trace_id == "a" * 32
        assert feedback.litellm_trace_id == "b" * 32
        assert feedback.service_name == "chat_service"
        assert feedback.model_name == "gpt-test"
        assert feedback.metadata == {
            "content_length": 12,
            "parent_message_id": user_msg.message_id,
            "message_role": "assistant",
        }
        assert len(scorer.calls) == 1
        assert scorer.calls[0][0].feedback_id == feedback.feedback_id
        assert scorer.calls[0][1].message_id == assistant.message_id

    async def test_feedback_updates_existing_record(self, service: ChatService, store: MemoryChatStore):
        chat = await service.create_chat(USER)
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
        )
        first = await service.submit_message_feedback(
            chat.chat_id,
            USER,
            assistant.message_id,
            rating="up",
            surface="web",
        )
        second = await service.submit_message_feedback(
            chat.chat_id,
            USER,
            assistant.message_id,
            rating="down",
            surface="web",
        )

        assert second.feedback_id == first.feedback_id
        assert second.rating == "down"
        assert len(store.feedbacks) == 1

    async def test_rejects_feedback_for_user_message(self, service: ChatService):
        chat = await service.create_chat(USER)
        user_msg = await service.create_message(chat.chat_id, USER, role="user", content="Q")

        with pytest.raises(ChatDomainError, match="assistant messages"):
            await service.submit_message_feedback(
                chat.chat_id,
                USER,
                user_msg.message_id,
                rating="up",
            )

    async def test_rejects_invalid_rating(self, service: ChatService):
        chat = await service.create_chat(USER)
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
        )

        with pytest.raises(ValueError, match="up' or 'down"):
            await service.submit_message_feedback(
                chat.chat_id,
                USER,
                assistant.message_id,
                rating="maybe",
            )

    async def test_chinese_feedback_comment_is_preserved_and_marked_for_translation(
        self,
        service: ChatService,
    ):
        chat = await service.create_chat(USER)
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
        )

        feedback = await service.submit_message_feedback(
            chat.chat_id,
            USER,
            assistant.message_id,
            rating="down",
            reason="safety_or_legal_concern",
            original_feedback="这个回答不清楚",
        )

        assert feedback.original_feedback == "这个回答不清楚"
        assert feedback.feedback_language == "zh"
        assert feedback.translation_status == "pending"
        assert feedback.translated_feedback is None
        assert feedback.pii_redaction_status == "no_pii_detected"

    async def test_rejects_invalid_reason(self, service: ChatService):
        chat = await service.create_chat(USER)
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
        )

        with pytest.raises(ValueError, match="reason"):
            await service.submit_message_feedback(
                chat.chat_id,
                USER,
                assistant.message_id,
                rating="down",
                reason="not_a_reason",
            )


# ===================================================================
# Chat creation
# ===================================================================


class TestCreateChat:
    async def test_creates_chat_with_title(self, service: ChatService):
        chat = await service.create_chat(USER, title="My Chat")
        assert chat.chat_id.startswith("chat_")
        assert chat.title == "My Chat"
        assert chat.user_id == USER

    async def test_creates_chat_with_metadata(self, service: ChatService):
        chat = await service.create_chat(USER, metadata={"platform": "test"})
        assert chat.metadata["platform"] == "test"

    async def test_active_leaf_starts_none(self, service: ChatService):
        chat = await service.create_chat(USER)
        assert chat.metadata.get("active_leaf_message_id") is None


class TestMessageFeedback:  # noqa: F811
    async def test_persists_assistant_feedback_with_trace_metadata(
        self,
        store: MemoryChatStore,
    ):
        scorer = FakeFeedbackScoreWriter()
        service = ChatService(store, feedback_score_writer=scorer)
        chat = await service.create_chat(USER)
        user_msg = await service.create_message(chat.chat_id, USER, role="user", content="Q")
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
            parent_message_id=user_msg.message_id,
            metadata={"langfuse_trace_id": "a" * 32, "litellm_trace_id": "b" * 32},
            service_name="chat_service",
            model_name="gpt-test",
        )

        feedback = await service.submit_message_feedback(
            chat.chat_id,
            USER,
            assistant.message_id,
            rating="down",
            reason="incorrect_or_incomplete",
            original_feedback="This mentions harshp@example.com",
            surface="web",
            feedback_source="message_actions",
            metadata={"content_length": 12, "raw_response": "must not persist"},
        )

        assert feedback.rating == "down"
        assert feedback.reason == "incorrect_or_incomplete"
        assert feedback.original_feedback == "This mentions harshp@example.com"
        assert feedback.feedback_language == "en"
        assert feedback.translation_status == "not_needed"
        assert feedback.pii_redaction_status == "redacted"
        assert feedback.langfuse_trace_id == "a" * 32
        assert feedback.litellm_trace_id == "b" * 32
        assert feedback.service_name == "chat_service"
        assert feedback.model_name == "gpt-test"
        assert feedback.metadata == {
            "content_length": 12,
            "parent_message_id": user_msg.message_id,
            "message_role": "assistant",
        }
        assert len(scorer.calls) == 1
        assert scorer.calls[0][0].feedback_id == feedback.feedback_id
        assert scorer.calls[0][1].message_id == assistant.message_id

    async def test_feedback_updates_existing_record(self, service: ChatService, store: MemoryChatStore):
        chat = await service.create_chat(USER)
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
        )
        first = await service.submit_message_feedback(
            chat.chat_id,
            USER,
            assistant.message_id,
            rating="up",
            surface="web",
        )
        second = await service.submit_message_feedback(
            chat.chat_id,
            USER,
            assistant.message_id,
            rating="down",
            surface="web",
        )

        assert second.feedback_id == first.feedback_id
        assert second.rating == "down"
        assert len(store.feedbacks) == 1

    async def test_rejects_feedback_for_user_message(self, service: ChatService):
        chat = await service.create_chat(USER)
        user_msg = await service.create_message(chat.chat_id, USER, role="user", content="Q")

        with pytest.raises(ChatDomainError, match="assistant messages"):
            await service.submit_message_feedback(
                chat.chat_id,
                USER,
                user_msg.message_id,
                rating="up",
            )

    async def test_rejects_invalid_rating(self, service: ChatService):
        chat = await service.create_chat(USER)
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
        )

        with pytest.raises(ValueError, match="up' or 'down"):
            await service.submit_message_feedback(
                chat.chat_id,
                USER,
                assistant.message_id,
                rating="maybe",
            )

    async def test_chinese_feedback_comment_is_preserved_and_marked_for_translation(
        self,
        service: ChatService,
    ):
        chat = await service.create_chat(USER)
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
        )

        feedback = await service.submit_message_feedback(
            chat.chat_id,
            USER,
            assistant.message_id,
            rating="down",
            reason="safety_or_legal_concern",
            original_feedback="这个回答不清楚",
        )

        assert feedback.original_feedback == "这个回答不清楚"
        assert feedback.feedback_language == "zh"
        assert feedback.translation_status == "pending"
        assert feedback.translated_feedback is None
        assert feedback.pii_redaction_status == "no_pii_detected"

    async def test_rejects_invalid_reason(self, service: ChatService):
        chat = await service.create_chat(USER)
        assistant = await service.create_message(
            chat.chat_id,
            USER,
            role="assistant",
            content="A",
        )

        with pytest.raises(ValueError, match="reason"):
            await service.submit_message_feedback(
                chat.chat_id,
                USER,
                assistant.message_id,
                rating="down",
                reason="not_a_reason",
            )


# ===================================================================
# Normal append flow (no branching)
# ===================================================================


class TestAppendFlow:
    """Simulates a normal conversation: user → assistant → user → assistant."""

    async def test_first_message_becomes_active_leaf(self, service: ChatService, store: MemoryChatStore):
        chat = await service.create_chat(USER)
        msg1 = await service.create_message(chat.chat_id, USER, role="user", content="Hello")

        updated_chat = await service.get_chat(chat.chat_id, USER)
        assert updated_chat.metadata["active_leaf_message_id"] == msg1.message_id
        assert msg1.parent_message_id is None  # First message has no parent
        assert msg1.sequence == 1

    async def test_second_message_chains_to_first(self, service: ChatService):
        chat = await service.create_chat(USER)
        user_msg = await service.create_message(chat.chat_id, USER, role="user", content="Hello")
        asst_msg = await service.create_message(chat.chat_id, USER, role="assistant", content="Hi!")

        assert asst_msg.parent_message_id == user_msg.message_id
        assert asst_msg.sequence == 2

        updated_chat = await service.get_chat(chat.chat_id, USER)
        assert updated_chat.metadata["active_leaf_message_id"] == asst_msg.message_id

    async def test_four_message_conversation(self, service: ChatService):
        """user → assistant → user → assistant all chain linearly."""
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")
        a2 = await service.create_message(chat.chat_id, USER, role="assistant", content="A2")

        assert u1.parent_message_id is None
        assert a1.parent_message_id == u1.message_id
        assert u2.parent_message_id == a1.message_id
        assert a2.parent_message_id == u2.message_id

        # Active leaf should be the last message
        updated = await service.get_chat(chat.chat_id, USER)
        assert updated.metadata["active_leaf_message_id"] == a2.message_id

    async def test_history_returns_full_chain(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")  # noqa: F841
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")  # noqa: F841
        a2 = await service.create_message(chat.chat_id, USER, role="assistant", content="A2")  # noqa: F841

        history = await service.get_ui_history(chat.chat_id, USER)
        assert len(history) == 4
        assert [m.content for m in history] == ["Q1", "A1", "Q2", "A2"]

    async def test_no_variants_in_linear_conversation(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")  # noqa: F841

        history = await service.get_ui_history(chat.chat_id, USER)
        for msg in history:
            assert msg.variant_count == 1


# ===================================================================
# Edit: branch with a new user message
# ===================================================================


class TestEditBranch:
    """Edit = new user message under a non-leaf parent, creating a branch."""

    async def test_edit_creates_branch(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")
        a2 = await service.create_message(chat.chat_id, USER, role="assistant", content="A2")  # noqa: F841

        # Edit: branch off a1 with a different user question
        u2_edit = await service.create_message(
            chat.chat_id, USER, role="user", content="Q2-edited",
            parent_message_id=a1.message_id,
        )

        # u2_edit should be a sibling of u2 (both under a1)
        assert u2_edit.parent_message_id == a1.message_id
        assert u2_edit.message_id != u2.message_id

    async def test_edit_creates_user_variant(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")

        # Edit: another user message under a1
        u2_edit = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="user", content="Q2-edited",
            parent_message_id=a1.message_id,
        )

        # Both u2 and u2_edit are user variants under a1
        variants = await service.list_variants(chat.chat_id, u2.message_id, USER)
        assert len(variants) == 2
        assert {v.content for v in variants} == {"Q2", "Q2-edited"}

    async def test_edit_switches_active_path(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")  # noqa: F841
        a2 = await service.create_message(chat.chat_id, USER, role="assistant", content="A2")  # noqa: F841

        # Edit from a1 — creates new branch
        u2_edit = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="user", content="Q2-edited",
            parent_message_id=a1.message_id,
        )
        a2_edit = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="assistant", content="A2-edited",
        )

        # History should show the NEW branch (active leaf is a2_edit)
        history = await service.get_ui_history(chat.chat_id, USER)
        contents = [m.content for m in history]
        assert contents == ["Q1", "A1", "Q2-edited", "A2-edited"]


# ===================================================================
# Regenerate: new assistant message under same user message
# ===================================================================


class TestRegenerate:
    """Regenerate = new assistant message under the same user message."""

    async def test_regenerate_creates_assistant_variant(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1-first")

        # Regenerate: another assistant under u1
        a1_regen = await service.create_message(
            chat.chat_id, USER, role="assistant", content="A1-regenerated",
            parent_message_id=u1.message_id,
        )

        assert a1_regen.parent_message_id == u1.message_id
        assert a1_regen.message_id != a1.message_id

        # Both a1 and a1_regen are assistant variants under u1
        variants = await service.list_variants(chat.chat_id, a1.message_id, USER)
        assert len(variants) == 2
        assert {v.content for v in variants} == {"A1-first", "A1-regenerated"}

    async def test_regenerate_history_shows_latest(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1-first")  # noqa: F841

        # Regenerate
        a1_regen = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="assistant", content="A1-regenerated",
            parent_message_id=u1.message_id,
        )

        history = await service.get_ui_history(chat.chat_id, USER)
        assert len(history) == 2
        assert history[0].content == "Q1"
        assert history[1].content == "A1-regenerated"  # Active path shows latest


# ===================================================================
# Variant selection
# ===================================================================


class TestVariantSelection:
    async def test_select_variant_switches_active_path(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")
        a2 = await service.create_message(chat.chat_id, USER, role="assistant", content="A2")  # noqa: F841

        # Create branch from a1
        u2_alt = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="user", content="Q2-alt",
            parent_message_id=a1.message_id,
        )
        a2_alt = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="assistant", content="A2-alt",
        )

        # Currently on the alt branch. Switch back to original u2.
        new_path = await service.select_variant(chat.chat_id, u2.message_id, USER)
        contents = [m.content for m in new_path]
        assert "Q2" in contents
        assert "A2" in contents
        assert "Q2-alt" not in contents

    async def test_variant_positions_are_correct(self, service: ChatService):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")
        a1_v1 = await service.create_message(
            chat.chat_id, USER, role="assistant", content="A1-v1",
            parent_message_id=u1.message_id,
        )
        a1_v2 = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="assistant", content="A1-v2",
            parent_message_id=u1.message_id,
        )
        a1_v3 = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="assistant", content="A1-v3",
            parent_message_id=u1.message_id,
        )

        variants = await service.list_variants(chat.chat_id, a1_v1.message_id, USER)
        assert len(variants) == 3
        assert variants[0].variant_position == 1
        assert variants[1].variant_position == 2
        assert variants[2].variant_position == 3


# ===================================================================
# History queries
# ===================================================================


class TestHistory:
    async def test_empty_chat_returns_empty_history(self, service: ChatService):
        chat = await service.create_chat(USER)
        history = await service.get_ui_history(chat.chat_id, USER)
        assert history == []

    async def test_history_follows_active_branch(self, service: ChatService):
        """When branches exist, history only shows the active path."""
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")

        # Branch 1 (becomes active)
        u2a = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="user", content="Q2-branch-A",
            parent_message_id=a1.message_id,
        )

        # Branch 2 (becomes active, replacing branch 1)
        u2b = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="user", content="Q2-branch-B",
            parent_message_id=a1.message_id,
        )

        history = await service.get_ui_history(chat.chat_id, USER)
        contents = [m.content for m in history]
        # Should show active branch (B), not both
        assert "Q2-branch-B" in contents
        assert "Q2-branch-A" not in contents

    async def test_history_with_content_parts(self, service: ChatService):
        chat = await service.create_chat(USER)
        parts = [
            {"type": "text", "text": "Hello", "order": 0},
            {"type": "tool-call", "toolCallId": "tc-1", "toolName": "search", "args": "{}", "order": 1},
        ]
        msg = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="assistant", content="Hello",
            content_parts=parts,
        )
        history = await service.get_ui_history(chat.chat_id, USER)
        assert len(history) == 1
        assert len(history[0].content_parts) == 2
        assert history[0].content_parts[1]["toolName"] == "search"


# ===================================================================
# Fork
# ===================================================================


class TestFork:
    async def test_fork_copies_messages(self, service: ChatService):
        chat = await service.create_chat(USER, title="Original")
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")  # noqa: F841
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")

        forked_chat, count = await service.fork_chat(chat.chat_id, USER, u2.message_id)
        assert count == 3  # u1, a1, u2
        assert forked_chat.title == "Fork of Original"
        assert forked_chat.chat_id != chat.chat_id

    async def test_fork_preserves_parent_chain(self, service: ChatService, store: MemoryChatStore):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")  # noqa: F841
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")

        forked_chat, count = await service.fork_chat(chat.chat_id, USER, u2.message_id)

        # Verify the forked messages have a valid parent chain
        forked_msgs = [
            m for m in store.messages.values()
            if m.chat_id == forked_chat.chat_id
        ]
        forked_msgs.sort(key=lambda m: (m.sequence or 0))
        assert len(forked_msgs) == 3
        assert forked_msgs[0].parent_message_id is None  # Root
        assert forked_msgs[1].parent_message_id == forked_msgs[0].message_id
        assert forked_msgs[2].parent_message_id == forked_msgs[1].message_id

    async def test_fork_does_not_include_branches(self, service: ChatService, store: MemoryChatStore):
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")
        # Branch A
        u2a = await service.create_message(  # noqa: F841
            chat.chat_id, USER, role="user", content="Q2-A",
            parent_message_id=a1.message_id,
        )
        # Branch B
        u2b = await service.create_message(
            chat.chat_id, USER, role="user", content="Q2-B",
            parent_message_id=a1.message_id,
        )

        # Fork at u2b (active branch)
        forked_chat, count = await service.fork_chat(chat.chat_id, USER, u2b.message_id)
        assert count == 3  # u1, a1, u2b — NOT u2a
        forked_msgs = [m for m in store.messages.values() if m.chat_id == forked_chat.chat_id]
        forked_contents = {m.content for m in forked_msgs}
        assert "Q2-B" in forked_contents
        assert "Q2-A" not in forked_contents


# ===================================================================
# Regression: parent_message_id=None vs omitted
# ===================================================================


class TestParentMessageIdSemantics:
    """Ensure the _UNSET sentinel vs explicit None distinction works correctly."""

    async def test_omitted_parent_uses_active_leaf(self, service: ChatService):
        """When parent_message_id is not passed, message chains to active_leaf."""
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")
        # Don't pass parent_message_id — should chain to a1 (active_leaf)
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")
        assert u2.parent_message_id == a1.message_id

    async def test_explicit_none_creates_root(self, service: ChatService):
        """When parent_message_id=None is explicitly passed, message is a root."""
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")  # noqa: F841
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")  # noqa: F841
        # Explicitly pass None — creates a root-level message
        u2 = await service.create_message(
            chat.chat_id, USER, role="user", content="Q2-root",
            parent_message_id=None,
        )
        assert u2.parent_message_id is None
        assert u2.sequence == 1  # Root-level

    async def test_explicit_parent_creates_branch(self, service: ChatService):
        """When parent_message_id=<id> is passed, message branches from that parent."""
        chat = await service.create_chat(USER)
        u1 = await service.create_message(chat.chat_id, USER, role="user", content="Q1")
        a1 = await service.create_message(chat.chat_id, USER, role="assistant", content="A1")  # noqa: F841
        u2 = await service.create_message(chat.chat_id, USER, role="user", content="Q2")  # noqa: F841
        a2 = await service.create_message(chat.chat_id, USER, role="assistant", content="A2")  # noqa: F841

        # Branch from u1 explicitly
        a1_alt = await service.create_message(
            chat.chat_id, USER, role="assistant", content="A1-alt",
            parent_message_id=u1.message_id,
        )
        assert a1_alt.parent_message_id == u1.message_id
