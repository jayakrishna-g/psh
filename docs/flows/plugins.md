# Plugins

Plugins add to the runtime without changing it. Code:
`apps/runtime/local_runtime/plugins/`. The plan they are part of is
`docs/design/independence-and-plugin-harness.md`. The built-in
features are becoming plugins one at a time; so far time, todo, web, memory,
plan, inline_html, transcript and personalization.

## Built-in plugins

They are listed in `plugins/builtin.py` and use the same `CairnlyPlugin` interface
as a package, so `GET /api/plugins` lists them and `disabled` turns one off.

| Plugin | Code | Adds |
| --- | --- | --- |
| `time` | `harness/capabilities/time/plugin.py` | `current_time`, for the agent and its subagents |
| `todo` | `harness/capabilities/todo/plugin.py` | the todo tools, `GET /api/workspaces/{id}/chats/{id}/todos` |
| `web` | `harness/capabilities/web/plugin.py` | `web_fetch` and `web_search` |
| `memory` | `harness/capabilities/memory/plugin.py` | the memory tools (read-only in plan mode), `GET /api/memory` |
| `plan` | `harness/capabilities/plan/plugin.py` | the plan tools (`write_plan` and `edit_plan` in plan mode only), `/api/workspaces/{id}/chats/{id}/plans` |
| `inline_html` | `harness/capabilities/inline_html/plugin.py` | `show_html` and `preview_html`, in a chat with the desktop attached |
| `transcript` | `harness/capabilities/transcript/plugin.py` | `search_transcript` and `read_transcript`, over the chat's own history |
| `personalization` | `harness/capabilities/personalization/plugin.py` | the tone and custom instructions from Settings, for the agent and its general-purpose subagent |

They differ from an installed plugin in five ways: their capabilities are not
wrapped (they are the runtime's own code), they join the agent in the order
`builtin_plugins()` lists them (those in `BEFORE_ARTIFACTS` before the
artifact tools, the rest after) and keep the route paths they had, their names
can't be taken, they start even when `config.toml` is unreadable, and they read
the runtime's own build inputs (its stores, the user's time zone) from
`AgentInfo.runtime`, which is not part of the plugin API.

Turning one off takes a restart and removes its tools and routes. With `plan`
off, plan mode has no way to write a plan, and the desktop's plan panel and
memory page get 404s for `plan` and `memory`. With `personalization` off, the
tone and custom instructions in Settings are kept but not applied. The Space
Assistant builds its own web, memory, time and personalization capabilities and
is not affected; neither are agents run over ACP, which add inline HTML and
transcript tools of their own.

The scratchpad stays in the runtime: it is how files, pastes and folders the
user attaches reach the model, so turning it off would silently drop them.

To use another todo package, turn the built-in off and name it:

```toml
[plugins]
disabled = ["todo"]
capabilities = ["pydantic_ai_todo:TodoCapability"]
```

That package keeps its list in memory, so it is not saved with the chat or shown
in the desktop's todo panel.

## A pydantic-ai capability

Install the package into the runtime's environment, then name its capability in
`<data dir>/config.toml` (`~/.cairnly/config.toml`, or `~/.cairnly-dev` in development):

```toml
[plugins]
capabilities = [
  "some_package:SomeCapability",                          # module:Class
  { spec = "Thinking", options = { effort = "low" } },    # serialization name
]
```

A serialization name is one of pydantic-ai's own, or one a Cairnly plugin lists in
`capability_types`. `options` are passed to the class's `from_spec`. Edits apply
from a chat's next turn; a file that does not parse keeps the last good config.
Replacing the code of a module that is already imported takes a restart.

## A Cairnly plugin

A package that needs more (settings, routes, a service, something running)
declares an entry point:

```toml
[project.entry-points."cairnly.plugins"]
dice = "cairnly_plugin_dice:plugin"
```

It names an object or class with any of the members of `CairnlyPlugin`
(`plugins/api.py`). Installing the package turns it on at the next start.

- `provides` / `requires`: a plugin starts after the plugins that provide what
  it requires. It calls `ctx.provide` in `start`, and users call `ctx.service`.
  The runtime provides `chats`, the chat service. `ctx.agent.chat` is the chat's
  record and `ctx.agent.user_id` its owner.
- `settings_model`: validates `[plugins.settings.<name>]`.
- `capabilities`: called for each chat agent, with `ctx.agent` set.
- `routes`: served under `/api/plugins/<name>`, behind the runtime's token.
- `start`: returns an `AsyncExitStack` that undoes it. Plugins stop in reverse
  order at shutdown.

Turn one off with `disabled = ["dice"]` under `[plugins]`; it is then never
imported. If `config.toml` is unreadable at startup, no installed plugin starts,
because the file may be the one that disables it.

A capability with an async `compaction_context` method keeps the text it returns
when the conversation is compacted.

## Rules

- **Only the user's config is read.** A project's `.cairnly/config.toml` is ignored:
  naming a capability runs code, so opening a repository must not do it.
- **Plugins run inside the runtime, with its access.** Installing one is the
  trust decision.
- **Plugin tools are reviewed in Auto mode**, like MCP tools, through
  `guard_external_toolset`. Outside Auto mode nothing asks before they run.
  They are available in Plan mode too. Provider-run (native) tools are not
  reviewed.
- **Built-in tools win.** A plugin tool whose name is taken is left out. This
  cannot see MCP tool names: a clash with one fails the turn, as a clash between
  two MCP servers does.
- **A failing plugin is left out** and reported, when it fails to load, start,
  build, or list its tools. A plugin whose request hooks or instructions raise
  during a turn still fails that turn.
- **Main chat agent only.** Subagents and the Space Assistant get no plugins.

`GET /api/plugins` lists what is installed and what is wrong with it.
