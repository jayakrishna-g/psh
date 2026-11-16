"""Which chat a scheduled run works in: a new one, its own one, or a branch.

Every run used to create a fresh chat, so a task could never carry anything
across runs and could never be given a conversation the user already had. The
three modes are the answers to "where does this run work?", and each has a
failure of its own that this file pins:

* **new** -- unchanged, and still what every task made before the choice
  existed reads as.
* **same** -- the run must not interleave with a person typing in that chat,
  and must not die because the chat was deleted.
* **branch** -- a fork of the previous run's chat, so the run sees history but
  cannot rewrite it. The first run has nothing to branch from, so it starts
  fresh.
"""

from __future__ import annotations

import pytest

from tests.scheduled_tasks.fakes import DEFAULT_PREFS, _make_task

pytestmark = pytest.mark.anyio


class _BusyStream:
    """A chat-stream stand-in that reports the named chat as in use."""

    def __init__(self, *busy: str) -> None:
        self._busy = set(busy)

    async def begin(self, chat_id: str, **_kwargs) -> None:
        return None

    async def emit(self, chat_id: str, _event_type: str, _payload) -> None:
        return None

    async def end(self, chat_id: str) -> None:
        return None

    def is_busy(self, chat_id: str) -> bool:
        return chat_id in self._busy


# ── the stored contract ──────────────────────────────────────────────────


async def test_a_task_created_before_the_choice_existed_runs_in_a_new_chat(scheduler_env):
    """Rows written before `chat_mode` existed carry nothing for it. They must
    read as "new" -- not fail to load, and not start reusing a chat."""
    env = scheduler_env
    task = await _make_task(env)
    assert task.chat_mode == "new"

    await env.service._execute(task.id, manual=False)

    assert len(env.manager.chat_repository.created) == 1


async def test_new_chat_mode_creates_a_fresh_chat_on_every_run(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, chat_mode="new")

    await env.service._execute(task.id, manual=False)
    await env.service._execute(task.id, manual=False)

    created = env.manager.chat_repository.created
    assert len(created) == 2
    assert created[0]["chat_id"] != created[1]["chat_id"]


# ── same chat ────────────────────────────────────────────────────────────


async def test_same_chat_mode_runs_in_one_chat_across_runs(scheduler_env):
    """The point of the mode: the second run sees the first one's work, because
    it is the same conversation."""
    env = scheduler_env
    task = await _make_task(env, chat_mode="same")

    await env.service._execute(task.id, manual=False)
    await env.service._execute(task.id, manual=False)

    created = env.manager.chat_repository.created
    assert len(created) == 1, "a same-chat run must not make a second chat"
    assert env.manager.prompts_run[0][0] == env.manager.prompts_run[1][0]
    runs = await env.store.list_runs(task.id)
    assert {run.chat_id for run in runs} == {created[0]["chat_id"]}


async def test_same_chat_skips_the_fire_instead_of_sharing_with_a_person(scheduler_env):
    """A run and a person in one chat would interleave two turns in a single
    transcript. The fire is skipped, not queued: an unattended run must not
    start a turn in a chat someone is typing in."""
    env = scheduler_env
    task = await _make_task(env, chat_mode="same")
    await env.service._execute(task.id, manual=False)
    chat_id = env.manager.chat_repository.created[0]["chat_id"]
    env.service._chat_stream = _BusyStream(chat_id)
    prompts_before = len(env.manager.prompts_run)

    await env.service._execute(task.id, manual=False)

    assert len(env.manager.prompts_run) == prompts_before, (
        "the run started a turn in a chat that was already busy"
    )
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "skipped_missed"
    assert (await env.store.get(task.id)).consecutive_failures == 0


async def test_reusing_a_chat_still_runs_under_the_task_s_own_posture(scheduler_env):
    """A turn reads its mode and model from the chat, not from the call. So a
    reused chat must be given the task's pins, or a task saved as Auto runs
    under whatever the chat happened to have -- and an unattended run waits an
    hour for an approval nobody is there to give."""
    env = scheduler_env
    task = await _make_task(
        env, chat_mode="same", permission_mode="edit", auto_mode=True
    )
    await env.service._execute(task.id, manual=False)
    await env.service._execute(task.id, manual=False)

    chat_id = env.manager.chat_repository.created[0]["chat_id"]
    pins = [
        update
        for update in env.manager.chat_repository.updated
        if update["chat_id"] == chat_id
    ]
    assert pins, "the reused chat was never given the task's settings"
    assert pins[-1]["composer_preferences"]["mode"] == "edit"
    assert pins[-1]["composer_preferences"]["auto_mode"] is True


async def test_reusing_a_chat_keeps_the_model_that_chat_already_had(scheduler_env):
    """A chat's preferences are one stored set, replaced whole rather than
    merged field by field. So writing the task's pins on their own cleared
    everything it does not pin -- the model included -- and the run that did it
    failed with "No LLM selected", as did every run after it, until the task
    auto-paused. A task pinning a posture but no model is the ordinary case:
    the agent tool always sends one and never sends a model."""
    env = scheduler_env
    task = await _make_task(
        env, chat_mode="same", permission_mode="edit", auto_mode=True
    )
    await env.service._execute(task.id, manual=False)
    await env.service._execute(task.id, manual=False)
    await env.service._execute(task.id, manual=False)

    chat_id = env.manager.chat_repository.created[0]["chat_id"]
    pins = [
        update
        for update in env.manager.chat_repository.updated
        if update["chat_id"] == chat_id and "composer_preferences" in update
    ]
    assert pins, "the reused chat was never given the task's settings"
    written = pins[-1]["composer_preferences"]
    assert written["mode"] == "edit", "the pin itself must still be applied"
    assert written["llm_id"] == DEFAULT_PREFS["llm_id"], (
        "applying the task's posture dropped the model the chat was using"
    )
    # Three runs, three turns: a cleared model fails the turn instead.
    assert len(env.manager.prompts_run) == 3
    runs = await env.store.list_runs(task.id)
    assert [run.outcome for run in runs] == ["success", "success", "success"]


async def test_a_chat_the_old_bug_already_cleared_gets_its_model_back(scheduler_env):
    """Merging is not enough on its own. A cleared set carries `llm_id` as an
    empty value, not as no value, so a merge preserves the emptiness and the
    turn still has no model. Those chats are already out there -- the bug
    shipped -- and nothing else would ever repair them."""
    env = scheduler_env
    task = await _make_task(
        env, chat_mode="same", permission_mode="edit", auto_mode=True
    )
    await env.service._execute(task.id, manual=False)

    chat = env.manager.chat_repository.created[0]
    # Exactly what the old write left behind: every field but the model.
    chat["composer_preferences"] = {"mode": "edit", "auto_mode": True, "llm_id": None}

    await env.service._execute(task.id, manual=False)

    assert chat["composer_preferences"]["llm_id"] == DEFAULT_PREFS["llm_id"], (
        "the run had a model and the chat had none; it should have been given one"
    )
    runs = await env.store.list_runs(task.id)
    assert [run.outcome for run in runs] == ["success", "success"]


async def test_a_cleared_chat_is_repaired_even_when_the_task_pins_nothing(scheduler_env):
    """The model is not one of the settings "pins nothing" leaves alone: it is
    the one thing a run cannot proceed without, so a chat missing it is
    repaired whatever the task pins."""
    env = scheduler_env
    task = await _make_task(env, chat_mode="same")
    await env.service._execute(task.id, manual=False)

    chat = env.manager.chat_repository.created[0]
    chat["composer_preferences"] = {"mode": "default", "llm_id": None}

    await env.service._execute(task.id, manual=False)

    assert chat["composer_preferences"]["llm_id"] == DEFAULT_PREFS["llm_id"]
    runs = await env.store.list_runs(task.id)
    assert [run.outcome for run in runs] == ["success", "success"]


async def test_the_pin_write_is_serialized_with_a_composer_save(scheduler_env):
    """Reading a chat's preferences and writing them back is a
    read-modify-write over the same stored set the composer save behind
    `PATCH /chats/{id}` writes. That save takes the chat's metadata lock, so
    unserialised, one landing between the read and the write would be
    reverted -- and `is_busy` says nothing about a save."""
    env = scheduler_env
    task = await _make_task(
        env, chat_mode="same", permission_mode="edit", auto_mode=True
    )
    await env.service._execute(task.id, manual=False)
    await env.service._execute(task.id, manual=False)

    chat_id = env.manager.chat_repository.created[0]["chat_id"]
    assert chat_id in env.manager.metadata_operations, (
        "the pin write never took the chat's metadata lock"
    )
    pins = [
        update
        for update in env.manager.chat_repository.updated
        if update["chat_id"] == chat_id and "composer_preferences" in update
    ]
    assert pins, "the reused chat was never given the task's settings"
    assert all(update["serialized"] for update in pins), (
        "a preference write happened outside the lock"
    )


async def test_a_chat_whose_settings_cannot_be_read_is_left_untouched(scheduler_env):
    """The pins are merged onto what the chat carries, so a read that fails
    leaves nothing safe to write: the pins on their own are exactly the write
    that clears the rest of the set. Better to run under the chat's own posture
    than to leave it with no model at all.

    Called directly rather than driven through a run, because a run cannot
    reach it: `_living_run_chat` reads the chat first and abandons the reuse on
    any failure there, so the second read never happens."""
    env = scheduler_env
    task = await _make_task(
        env, chat_mode="same", permission_mode="edit", auto_mode=True
    )
    await env.service._execute(task.id, manual=False)

    chat_id = env.manager.chat_repository.created[0]["chat_id"]
    env.manager.chat_repository.updated.clear()
    env.manager.chat_repository.get_chat_failures.add(chat_id)

    # No exception: a run whose pins cannot be applied still works.
    await env.service._apply_pins(chat_id, task, dict(DEFAULT_PREFS))

    assert env.manager.chat_repository.updated == [], (
        "a failed read must write nothing at all -- writing the pins alone is "
        "the bug this path exists to avoid"
    )


async def test_a_task_that_pins_nothing_leaves_its_chat_s_settings_alone(scheduler_env):
    """Unpinned means "whatever this chat uses" — including a model the user
    picked there themselves, which a scheduled task must not overwrite."""
    env = scheduler_env
    task = await _make_task(env, chat_mode="same")
    await env.service._execute(task.id, manual=False)
    await env.service._execute(task.id, manual=False)

    chat_id = env.manager.chat_repository.created[0]["chat_id"]
    preferences_writes = [
        update
        for update in env.manager.chat_repository.updated
        if update["chat_id"] == chat_id and "composer_preferences" in update
    ]
    assert preferences_writes == []


async def test_same_chat_recovers_when_its_chat_was_deleted(scheduler_env):
    """Deleting the chat a task works in must not kill the task."""
    env = scheduler_env
    task = await _make_task(env, chat_mode="same")
    await env.service._execute(task.id, manual=False)
    first = env.manager.chat_repository.created[0]["chat_id"]
    env.manager.chat_repository.missing = {first}

    await env.service._execute(task.id, manual=False)

    created = env.manager.chat_repository.created
    assert len(created) == 2, "the run should have made itself a new chat"
    assert created[1]["chat_id"] != first
    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "success"


# ── branch ───────────────────────────────────────────────────────────────


async def test_branch_starts_the_first_run_in_a_new_chat(scheduler_env):
    """Nothing to branch from yet."""
    env = scheduler_env
    task = await _make_task(env, chat_mode="branch")

    await env.service._execute(task.id, manual=False)

    assert len(env.manager.chat_repository.created) == 1
    assert env.manager.chat_repository.forked == []


async def test_branch_forks_the_previous_run_chat(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, chat_mode="branch")

    await env.service._execute(task.id, manual=False)
    first = env.manager.chat_repository.created[0]["chat_id"]
    await env.service._execute(task.id, manual=False)

    assert env.manager.chat_repository.forked == [first], (
        "the second run should branch the chat the first one left behind"
    )
    runs = await env.store.list_runs(task.id)
    assert runs[0].chat_id != first, "a branch is a new chat, not the old one"


async def test_branch_never_writes_into_the_chat_it_came_from(scheduler_env):
    """The parent chat is the record of what the earlier run did."""
    env = scheduler_env
    task = await _make_task(env, chat_mode="branch")

    await env.service._execute(task.id, manual=False)
    first = env.manager.chat_repository.created[0]["chat_id"]
    await env.service._execute(task.id, manual=False)

    assert [chat_id for chat_id, _ in env.manager.prompts_run][-1] != first


async def test_branch_falls_back_to_a_new_chat_when_the_parent_is_gone(scheduler_env):
    env = scheduler_env
    task = await _make_task(env, chat_mode="branch")
    await env.service._execute(task.id, manual=False)
    first = env.manager.chat_repository.created[0]["chat_id"]
    env.manager.chat_repository.missing = {first}

    await env.service._execute(task.id, manual=False)

    runs = await env.store.list_runs(task.id)
    assert runs[0].outcome == "success"
    assert runs[0].chat_id != first


# ── the HTTP contract ────────────────────────────────────────────────────


async def test_the_api_stores_and_returns_the_chat_mode(api):
    client, env = api.client, api.env
    body = {
        "workspace_id": env.workspace.id,
        "title": "Daily digest",
        "prompt": "Summarize today",
        "schedule_type": "cron",
        "cron_expression": "0 9 * * *",
        "chat_mode": "same",
    }
    created = (await client.post("/api/scheduler/tasks", json=body)).json()
    assert created["chat_mode"] == "same"

    changed = (
        await client.patch(
            f"/api/scheduler/tasks/{created['id']}", json={"chat_mode": "branch"}
        )
    ).json()
    assert changed["chat_mode"] == "branch"


async def test_the_api_defaults_a_task_to_a_new_chat(api):
    client, env = api.client, api.env
    body = {
        "workspace_id": env.workspace.id,
        "title": "Daily digest",
        "prompt": "Summarize today",
        "schedule_type": "cron",
        "cron_expression": "0 9 * * *",
    }
    created = (await client.post("/api/scheduler/tasks", json=body)).json()
    assert created["chat_mode"] == "new"


async def test_the_api_rejects_an_unknown_chat_mode(api):
    client, env = api.client, api.env
    body = {
        "workspace_id": env.workspace.id,
        "title": "Daily digest",
        "prompt": "Summarize today",
        "schedule_type": "cron",
        "cron_expression": "0 9 * * *",
        "chat_mode": "reuse-everything",
    }
    resp = await client.post("/api/scheduler/tasks", json=body)
    assert resp.status_code == 422
