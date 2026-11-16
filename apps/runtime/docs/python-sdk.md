# Python Agent SDK

The Python agent SDK is the `zod_runtime` package in
`apps/runtime`. It starts a private local-runtime worker, registers a
workspace, runs prompts through the normal runtime chat stack, and exposes both
Claude-style async message iteration and blocking prompt helpers.

## Install

Use the runtime package from this repo:

```bash
cd apps/runtime
uv sync --offline
```

For local source use, point Python at the runtime package and shared SDK:

```bash
export PYTHONPATH="$PWD:$PWD/../../packages/zod-sdk${PYTHONPATH:+:$PYTHONPATH}"
```

## Authenticate

Prefer a Zod API key (`zod_sk_...`, created on the web client's API Keys page):

```bash
export ZOD_API_KEY="zod_sk_..."
export ZOD_LLM_ID="kimi-k2.6"
```

The SDK stores `ZOD_API_KEY` as the private worker bearer credential. The
gateway validates it directly through Supabase's `validate_api_key` function.

Use explicit service URLs when discovery is not available:

```bash
export RUNTIME_SUPABASE_URL=https://<project>.supabase.co
export RUNTIME_API_GATEWAY_URL=https://zod-gateway.example.com
export RUNTIME_REGISTRY_URL=https://zod-registry.example.com
```

## Query Helper

Use `query()` for one-shot automation. It creates a private worker, runs the
prompt, yields live typed messages, then closes the worker.

```python
import asyncio
from zod_runtime import AssistantMessage, EventMessage, ResultMessage, ZodAgentOptions, query


async def main() -> None:
    options = ZodAgentOptions(
        workspace=".",
        mode="full_access",
        instructions="Fix the requested issue and summarize the result.",
    )
    async for message in query(prompt="Run the focused tests.", options=options):
        if isinstance(message, AssistantMessage):
            print("".join(block.text for block in message.content))
        elif isinstance(message, EventMessage):
            print("event:", message.event_type)
        elif isinstance(message, ResultMessage):
            print(message.chat_id, message.usage)


asyncio.run(main())
```

`query()` accepts either a string prompt or an async iterable that yields
strings or objects with string `content`/`text` fields. It streams
`AssistantMessage` for text deltas, `EventMessage` for non-text runtime events
such as usage/tool/status events, and a final `ResultMessage` with the full
`PromptResult`.

SDK prompt helpers do not impose a timeout by default. Pass `timeout=<seconds>`
to `query()`, `prompt()`, `aprompt()`, `prompt_json()`, or `stream_prompt()` only
when the caller wants SDK-side timeout enforcement.

## Reusable Agent

```python
from zod_runtime import zod

with zod(workspace=".", mode="edit") as agent:
    result = agent.prompt("Review the current diff and summarize risks.")
    print(result.text)
    print(result.chat_id)
```

Synchronous streaming:

```python
from zod_runtime import AssistantMessage, ResultMessage, zod

with zod(workspace=".", mode="edit") as agent:
    for message in agent.stream_prompt("Fix the smallest failing test."):
        if isinstance(message, AssistantMessage):
            print(message.content[0].text, end="", flush=True)
        elif isinstance(message, ResultMessage):
            print("\nfinished:", message.chat_id)
```

Async usage:

```python
import asyncio
from zod_runtime import ResultMessage, zod


async def main() -> None:
    async with zod(workspace=".", mode="full_access") as agent:
        result = await agent.aprompt("Fix the failing tests.")
        print(result.text)
        async for message in agent.query("Summarize the changes."):
            if isinstance(message, ResultMessage):
                print(message.result)


asyncio.run(main())
```

Structured JSON output:

```python
from zod_runtime import ZodStructuredOutputError, zod

schema = {
    "type": "object",
    "properties": {"summary": {"type": "string"}, "risk": {"type": "string"}},
    "required": ["summary", "risk"],
}

try:
    with zod(workspace=".", mode="read") as agent:
        payload = agent.prompt_json("Summarize the current diff.", schema=schema)
        print(payload["summary"])
except ZodStructuredOutputError as exc:
    print(f"Expected JSON but got invalid output: {exc}")
```

Hooks:

```python
from zod_runtime import HookInput, zod


def log_hook(payload: HookInput) -> None:
    if payload.hook_event == "PreToolUse":
        print("tool:", payload.tool_name, payload.tool_call_id)
    elif payload.hook_event == "Stop" and payload.result is not None:
        print("tokens:", payload.result.usage)


with zod(
    workspace=".",
    mode="full_access",
    hooks={
        "UserPromptSubmit": log_hook,
        "PreToolUse": log_hook,
        "PostToolUse": log_hook,
        "Stop": log_hook,
    },
) as agent:
    list(agent.stream_prompt("Make the requested code change."))
```

Supported hook keys are `SessionStart`, `UserPromptSubmit`, `Event`,
`PreToolUse`, `PostToolUse`, `Stop`, raw runtime event names such as
`tool_call` or `usage`, and `*` for all hook payloads. Hook callbacks are
synchronous callables; async hook functions are rejected.

Permission callback:

```python
from zod_runtime import ToolPermissionDecision, ToolPermissionRequest, zod


def decide(request: ToolPermissionRequest) -> ToolPermissionDecision:
    if request.tool_name == "write":
        return ToolPermissionDecision(approved=True, persist=True)
    return ToolPermissionDecision(
        approved=False,
        message=f"{request.tool_name} is not allowed in this automation.",
    )


with zod(
    workspace=".",
    mode="edit",
    permission_callback=decide,
) as agent:
    print(agent.prompt("Update the generated file.").text)
```

SDK runs stay non-interactive by default. When `permission_callback` is set,
runtime tool approvals are sent to the callback one tool call at a time and the
SDK resumes the same turn with allow/deny decisions. The callback may return
`ToolPermissionDecision`, `True`/`False`, a dict with `approved`, `message`, and
`persist`, or `None` to deny. Elicitation/user-question requests are still not
supported in SDK mode.

Session inspection and metadata:

```python
from zod_runtime import (
    get_session_messages,
    list_sessions,
    rename_session,
    tag_session,
    zod,
)

data_dir = ".zod-sdk-data"

with zod(workspace=".", mode="edit", data_dir=data_dir) as agent:
    result = agent.prompt("Review the current diff.")

sessions = list_sessions(data_dir=data_dir, limit=10)
messages = get_session_messages(result.chat_id, data_dir=data_dir)
rename_session(result.chat_id, "Diff review", data_dir=data_dir)
tag_session(result.chat_id, "needs-followup", data_dir=data_dir)

print(sessions[0].title, messages[-1].content)
```

Session helpers read persisted runtime data without starting a worker. They are
useful only when you pass a persistent `data_dir`; SDK-owned temporary data
directories are deleted when the agent closes.

Custom tools:

```python
from zod_runtime import create_sdk_mcp_server, tool, zod


def lookup_ticket(ticket_id: str) -> dict[str, str]:
    return {"ticket_id": ticket_id, "status": "open"}


lookup_ticket_tool = tool(
    "lookup_ticket",
    "Look up a ticket by id.",
    {
        "type": "object",
        "properties": {"ticket_id": {"type": "string"}},
        "required": ["ticket_id"],
    },
)(lookup_ticket)

ticket_server = create_sdk_mcp_server(
    name="ticket-tools",
    tools=[lookup_ticket_tool],
)

with zod(
    workspace=".",
    mode="full_access",
    sdk_mcp_servers=[ticket_server],
) as agent:
    print(agent.prompt("Check issue #248 and summarize it.").text)
```

SDK tools are exposed to the runtime as generated stdio MCP servers. Tool
functions must be top-level importable Python functions because the MCP server
runs in a child process. Function type hints drive FastMCP's runtime schema;
the `input_schema` argument is also written into the SDK manifest for
inspection and documentation.

## Agent Options

```python
agent = zod(
    workspace=".",
    cwd=".",
    mode="full_access",
    model="kimi-k2.6",
    api_key="zod_sk_...",
    instructions="Do not ask questions; finish autonomously.",
    extra_tool_server_ids=["playwright"],
    disabled_mcp_server_ids=["slow-server"],
    gateway_url="https://zod-gateway.example.com",
    registry_url="https://zod-registry.example.com",
    supabase_url="https://<project>.supabase.co",
    hooks={"Stop": lambda payload: print(payload.result.usage if payload.result else None)},
    permission_callback=decide,
    sdk_mcp_servers=[ticket_server],
)
```

The same fields are available through `ZodAgentOptions` for `query()`.

Modes:

- `read` maps to runtime plan/read-only behavior.
- `edit` allows normal workspace edits.
- `full_access` maps to the runtime dangerous-edit mode.

Session controls:

```python
agent.set_mode("read")
agent.set_model("kimi-k2.6")
agent.toggle_mcp_server("slow-server", enabled=False)
server_info = agent.get_server_info()
new_chat_id = agent.reset_session()
agent.close()
```

Structured helpers:

```python
payload = agent.prompt_json("Return a JSON status object.")
payload = await agent.aprompt_json("Return a JSON status object.")
```

Session helpers:

```python
sessions = list_sessions(data_dir=".zod-sdk-data")
info = get_session_info("chat_abc123", data_dir=".zod-sdk-data")
messages = get_session_messages("chat_abc123", data_dir=".zod-sdk-data")
rename_session("chat_abc123", "Release audit", data_dir=".zod-sdk-data")
tag_session("chat_abc123", "release", data_dir=".zod-sdk-data")
```

`PromptResult` contains:

- `text`
- `chat_id`
- `events`
- `usage`
- `committed_message_id`
- `user_message_id`
- `raw`

`query()` yields:

- `AssistantMessage` with `content: list[TextBlock]`.
- `EventMessage` with the raw runtime event and `event_type`.
- `ResultMessage` with `result`, `usage`, `duration_ms`, and the full
  `prompt_result`.

## Harbor

Harbor can use the same SDK through `zod_runtime.harbor:ZodHarborAgent`.
Set `ZOD_API_KEY` and `ZOD_LLM_ID`, then run Harbor with:

```bash
uv run --offline --no-sync --with harbor harbor run \
  --path /path/to/harbor-task \
  --agent zod_runtime.harbor:ZodHarborAgent \
  --model "$ZOD_LLM_ID" \
  --yes
```

The Harbor adapter downloads the task workspace during `setup()`, runs Zod
against the local synced workspace in `run()`, and uploads the workspace back
after the prompt completes.

## Error Handling

Catch `ZodRuntimeError` for all SDK failures, or use specific subclasses:

```python
from zod_runtime import ZodPromptError, ZodRuntimeError, zod

try:
    with zod(workspace=".") as agent:
        result = agent.prompt("Run the benchmark.")
except ZodPromptError as exc:
    print(f"Prompt failed: {exc}")
except ZodRuntimeError as exc:
    print(f"SDK failed: {exc}")
```

SDK runs are non-interactive unless a `permission_callback` is configured.
Approval requests without a callback raise `ZodApprovalError`; elicitation
requests raise `ZodElicitationError`.
