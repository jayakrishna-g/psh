"""Completed work, and a subagent waiting for its parent, wake a subscribed agent."""

import pytest
from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.task_listener import BackgroundTaskListener, subagent_task_snapshots
from pydantic import ValidationError
from pydantic_ai import RunContext
from pydantic_ai.models.test import TestModel
from pydantic_ai.usage import RunUsage
from subagents_pydantic_ai.message_bus import TaskManager
from subagents_pydantic_ai.types import TaskHandle, TaskStatus
from tests.harness.test_task_listener import backend, command, finished  # noqa: F401


async def test_monitor_tool_rejects_output_timer_and_event_filters(backend):  # noqa: F811
    async def deliver(_):
        return True

    ctx = RunContext(deps=HarnessDeps(backend=backend, chat_id='chat', task_listener=BackgroundTaskListener(deliver)),
                     model=TestModel(), usage=RunUsage())
    tool = (await HarnessConsoleCapability(mode='dangerous-edit').get_toolset().get_tools(ctx))['task_listen']
    for option, value in [('output_contains', 'READY'), ('or_after', 1), ('on', ['failure'])]:
        with pytest.raises(ValidationError):
            tool.args_validator.validate_python({'shell_id': 'bg_1', option: value})


async def test_shell_wakeup_waits_for_a_real_exit_code(backend):  # noqa: F811
    events = []

    async def deliver(event):
        events.append(event)
        return True

    task = backend.execute_background(command('import time; time.sleep(30)'))
    listener = BackgroundTaskListener(deliver)
    listener.listen('chat', backend, task.shell_id)
    snapshot = backend.background_task_snapshots()[0]
    await listener.observe('chat', backend, [{**snapshot, 'output': 'READY\nERROR\n'}])
    await listener.observe('chat', backend, [{**snapshot, 'running': False, 'exit_code': None}])
    assert events == []
    await listener.observe('chat', backend, [{**snapshot, 'running': False, 'exit_code': 7}])
    assert [(event.event, event.exit_code) for event in events] == [('exit', 7)]


async def test_subagent_question_wakes_once_then_completion_has_an_exit_result(backend):  # noqa: F811
    events = []

    async def deliver(event):
        events.append(event)
        return True

    manager = TaskManager()
    handle = TaskHandle(task_id='child', subagent_name='general-purpose', description='Finish the report')
    handle.status = TaskStatus.RUNNING
    manager.handles[handle.task_id] = handle
    listener = BackgroundTaskListener(deliver)
    listener.listen_many('chat', backend, [handle.task_id], task_managers=[manager])
    handle.status = TaskStatus.WAITING_FOR_ANSWER
    handle.pending_question, handle.question_id = 'Which version?', 1
    await listener.observe('chat', backend, subagent_task_snapshots([manager]))
    await listener.observe('chat', backend, subagent_task_snapshots([manager]))
    assert [(event.event, event.payload['question']) for event in events] == [('question', 'Which version?')]
    assert listener.list_active('chat'), 'A question keeps the subscription for the answer and exit'
    # Asking the same text again is a new question.
    handle.question_id = 2
    await listener.observe('chat', backend, subagent_task_snapshots([manager]))
    assert [event.payload['question_id'] for event in events] == [1, 2]
    events.clear()
    handle.status = TaskStatus.COMPLETED
    handle.pending_question = None
    handle.result = 'Report complete'
    await listener.observe('chat', backend, subagent_task_snapshots([manager]))
    await listener.observe('chat', backend, subagent_task_snapshots([manager]))
    assert [(event.event, event.exit_code) for event in events] == [('exit', 0)]
    assert events[0].payload['result'] == 'Report complete'


async def test_a_question_the_parent_already_has_or_that_was_answered_never_wakes(backend):  # noqa: F811
    events = []

    async def deliver(event):
        events.append(event)
        return True

    manager = TaskManager()
    handle = TaskHandle(task_id='child', subagent_name='general-purpose', description='Finish the report')
    handle.status = TaskStatus.WAITING_FOR_ANSWER
    handle.pending_question, handle.question_id = 'Which version?', 1
    manager.handles[handle.task_id] = handle
    listener = BackgroundTaskListener(deliver)
    # The ``task`` call returned this question when it handed the child off.
    listener.listen_many('chat', backend, [handle.task_id], task_managers=[manager],
                         delivered_question=1)
    await listener.observe('chat', backend, subagent_task_snapshots([manager]))
    assert events == []

    handle.pending_question, handle.question_id = 'Overwrite it?', 2
    listener._deliver = None  # admission unavailable: the question stays pending
    await listener.observe('chat', backend, subagent_task_snapshots([manager]))
    handle.status = TaskStatus.RUNNING
    handle.pending_question = None
    listener._deliver = deliver
    await listener.observe('chat', backend, subagent_task_snapshots([manager]))
    assert events == [], 'A question answered before admission is dropped'


@pytest.mark.parametrize('status,code', [('completed', 0), ('failed', 1), ('cancelled', 130)])
def test_subagent_terminal_statuses_have_task_exit_results(status, code):
    manager = TaskManager()
    handle = TaskHandle(task_id='child', subagent_name='general-purpose', description='Finish the report')
    handle.status = status
    manager.handles[handle.task_id] = handle
    assert subagent_task_snapshots([manager])[0]['exit_code'] == code
