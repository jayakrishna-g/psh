# ChatLifecycle Controller Actions

This document is generated from `ChatLifecycleController` and runtime call sites.

## Controller Actions

| Action | Event(s) | Composes | Description |
|---|---|---|---|
| `prepare_requested` | `PREPARE_REQUESTED` | - | - |
| `prepare_succeeded` | `PREPARE_SUCCEEDED` | - | - |
| `prepare_failed` | `PREPARE_FAILED` | - | - |
| `prepare_failed_if_preparing` | `PREPARE_FAILED` | - | Fire PREPARE_FAILED only if the chat is still PREPARING.

The state check and the transition happen under the lifecycle lock in
one step, so a cleanup that races another writer (a close, or an
interrupted build's own queued reset) becomes a no-op instead of an
invalid-event error. Returns whether the transition fired. |
| `turn_started` | `TURN_STARTED` | - | - |
| `approval_requested` | `APPROVAL_REQUESTED` | - | - |
| `approval_resolved` | `APPROVAL_RESOLVED` | - | - |
| `turn_completed` | `TURN_COMPLETED` | - | - |
| `turn_failed` | `TURN_FAILED` | - | - |
| `stop_requested` | `STOP_REQUESTED` | - | - |
| `stop_ready_to_persist` | `STOP_READY_TO_PERSIST` | - | - |
| `persist_succeeded` | `PERSIST_SUCCEEDED` | - | - |
| `persist_failed` | `PERSIST_FAILED` | - | - |
| `error_recovered` | `ERROR_RECOVERED` | - | - |
| `suspend_requested` | `SUSPEND_REQUESTED` | - | - |
| `stale_timeout_elapsed` | `STALE_TIMEOUT_ELAPSED` | - | - |
| `close_requested` | `CLOSE_REQUESTED` | - | - |
| `fail_active_turn_persistence` | - | `persist_failed`, `turn_failed` | Move an active turn through failed persistence into ERROR. |
| `fail_stopped_turn_persistence` | - | `persist_failed`, `stop_ready_to_persist` | Move a stopped turn through failed persistence into ERROR. |

## Invocation Sites

| File | Context | Call |
|---|---|---|
| `local_runtime/acp/external.py` | `_ask` | `self._lifecycle_controller.approval_requested()` |
| `local_runtime/acp/external.py` | `_ask` | `self._lifecycle_controller.approval_resolved()` |
| `local_runtime/chat/agent.py` | `__init__` | `ChatLifecycleController(self._lifecycle)` |
| `local_runtime/chat/agent.py` | `suspend` | `self._lifecycle_controller.suspend_requested()` |
| `local_runtime/chat/agent.py` | `mark_stale` | `self._lifecycle_controller.stale_timeout_elapsed()` |
| `local_runtime/chat/agent.py` | `close` | `self._lifecycle_controller.close_requested()` |
| `local_runtime/chat/agent.py` | `run_turn` | `self._lifecycle_controller.error_recovered()` |
| `local_runtime/chat/agent.py` | `run_turn` | `self._lifecycle_controller.turn_started()` |
| `local_runtime/chat/agent.py` | `run_turn` | `self._lifecycle_controller.fail_active_turn_persistence()` |
| `local_runtime/chat/agent.py` | `run_turn` | `self._lifecycle_controller.fail_stopped_turn_persistence()` |
| `local_runtime/chat/agent.py` | `run_turn` | `self._lifecycle_controller.persist_failed()` |
| `local_runtime/chat/agent.py` | `run_turn` | `controller.turn_completed()` |
| `local_runtime/chat/agent.py` | `run_turn` | `controller.persist_succeeded()` |
| `local_runtime/chat/agent.py` | `run_turn` | `controller.stop_ready_to_persist()` |
| `local_runtime/chat/agent.py` | `run_turn` | `controller.persist_succeeded()` |
| `local_runtime/chat/agent.py` | `run_turn` | `controller.persist_succeeded()` |
| `local_runtime/chat/agent.py` | `_ensure_built` | `self._lifecycle_controller.prepare_requested()` |
| `local_runtime/chat/agent.py` | `_ensure_built` | `self._lifecycle_controller.prepare_succeeded()` |
| `local_runtime/chat/agent.py` | `_abandon_build` | `self._lifecycle_controller.prepare_failed_if_preparing()` |
| `local_runtime/chat/turn/runner.py` | `stream` | `controller.prepare_requested()` |
| `local_runtime/chat/turn/runner.py` | `stream` | `controller.prepare_succeeded()` |
| `local_runtime/chat/turn/runner.py` | `stream` | `controller.turn_started()` |
| `local_runtime/chat/turn/runner.py` | `stream` | `controller.turn_started()` |
| `local_runtime/chat/turn/runner.py` | `_wait_for_approval` | `agent._lifecycle_controller.approval_requested()` |
| `local_runtime/chat/turn/runner.py` | `_wait_for_approval` | `agent._lifecycle_controller.approval_resolved()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_completed_turn` | `self._lifecycle.turn_completed()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_completed_turn` | `self._lifecycle.persist_failed()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_completed_turn` | `self._lifecycle.persist_succeeded()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_failed_turn` | `self._lifecycle.turn_failed()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_failed_turn` | `self._lifecycle.persist_failed()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_failed_turn` | `self._lifecycle.persist_succeeded()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_stopped_turn` | `self._lifecycle.stop_requested()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_stopped_turn` | `self._lifecycle.stop_ready_to_persist()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_stopped_turn` | `self._lifecycle.persist_failed()` |
| `local_runtime/persistence/chat/chat_turns.py` | `persist_stopped_turn` | `self._lifecycle.persist_succeeded()` |
