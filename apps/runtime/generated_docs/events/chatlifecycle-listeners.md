# ChatLifecycle Event Listeners

This document is generated from the ChatLifecycle event bus wiring.

## Bus

- Domain: `chatlifecycle`
- Bus: `local_runtime.event_bus.core.RuntimeEventBus`
- Event payload: `local_runtime.chatlifecycle.schema.ChatLifecycleTransition`
- Snapshot payload: `local_runtime.chatlifecycle.schema.ChatLifecycleSnapshot`

## Registered Listeners

| Domain | Scope | Listener | Kind |
|---|---|---|---|
| `chatlifecycle` | `*` | `local_runtime.chatlifecycle.events_router.log_chatlifecycle_transition` | `async` |
