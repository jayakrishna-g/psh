# Opencode parity tracker

The local runtime borrows ideas from
[github.com/sst/opencode](https://github.com/sst/opencode) (the open-source
coding agent). This doc tracks where we match, where we differ on purpose,
and what's deferred to follow-up phases.

The goal is *not* mechanical parity. We want the user-facing model — modes,
prompts, permissions, subagents, sessions — to feel familiar to anyone
arriving from opencode. Internal implementation can diverge wherever we
have a better fit (e.g. our chat-state machine and our gateway-proxied
LLM calls).

## Phase 1 — shipped

| Feature | opencode | This repo (Phase 1) |
|---|---|---|
| Mode names | `build` (full) / `plan` (read-only) | `edit` (default) / `plan` / `dangerous-edit` |
| Mode prompts | `prompt: "{file:./prompts/build.txt}"` per agent | Jinja2 templates at `agent/prompts/modes/<mode>.md.j2` |
| Per-mode tool gates | `{tool: bool}` in JSON config | Hardcoded `ModeProfile` (Pydantic) per mode |
| Per-call approval | `permission: { edit: ask, bash: ask }` | `.cairnly/permissions.json` rules + `PermissionEvaluator` |
| System-prompt composition | Identity + per-agent prompt | §1 identity → §1.5 mode framing → §2 environment → §3 user files → §4 memory → §5 console |
| Persistent memory | `AGENTS.md` + memory tool | Typed-entry store under `<data-root>/workspaces/<id>/memory/` |
| Subagents (default) | `general` (full), `explore` (read-only) | `general` (`SubAgentCapability`) |
| Workspace path source | per-project root | `WorkspaceModel.workspace_root` keyed by `workspace_id` |
| Session model | per-thread | `ChatAgent` per chat (state machine) |

### Phase-1 mode semantics

- **edit** — the default. Full toolset; writes/edits require approval, while
  read-only execute commands can auto-run after safecmd-backed validation.
  The permission evaluator runs against `.cairnly/permissions.json` + global
  rules; `allow`/`ask`/`deny` decisions take precedence over the static
  approval flags.
- **plan** — read-only. `write` and `edit` are filtered out before
  the model sees them. `execute` is available only for safecmd-validated
  read-only commands; anything else is denied rather than sent for approval.
- **dangerous-edit** — full toolset, no approval gates, **no permission
  evaluator at all**. Skips the load entirely. `ToolErrorShield` stays on as a
  safety net.

## Phase 2 — deferred

| Feature | opencode | Plan |
|---|---|---|
| Mode aliases | `build` ≡ our `edit` | Accept `build` as alias of `edit` on the wire |
| Custom user modes | `.opencode/modes/<name>.md` (project) + `~/.config/opencode/modes/<name>.md` (global) | Same convention under `.cairnly/modes/<name>.md` |
| User-overridable prompts | `prompt: "{file:./path}"` | Mode templates loadable from workspace, falling back to bundled |
| Per-mode model | `model: "provider/model-id"` | Honour `mode.model` override; chat row's composer prefs stay the default |
| Per-mode temperature / top_p | yes | Plumb through model_settings |
| Per-chat thinking level | `reasoningEffort` per-model option (`low`/`high`/`max`) on the openai-compatible provider | `ComposerPreferences.thinking_level` → `ReasoningEffort(effort=...)` capability on the main agent; sets the provider-specific `openai_reasoning_effort` so the level reaches the gateway as `reasoning_effort` verbatim (the unified `Thinking` map has no `max`); subagents excluded |
| Per-mode step budget | `steps: number` | Map to `max_concurrency` / per-turn iteration cap |
| Custom subagents | `.opencode/agent/<name>.md` | Add subagent loading + `@name` mention syntax |
| `explore` subagent | yes | Read-only subagent variant |
| LSP integration | Established implementation has opt-in LSP; V2 docs currently say its runtime is not implemented | [Cairnly-managed LSP plan](../../../docs/design/cairnly-managed-lsp-plan.md): Runtime-owned installable servers, editor sessions, and later agent diagnostics; no agent-framework LSP dependency |
| Config schema | `opencode.json` validated against `opencode.ai/config.json` | `.cairnly/config.json` + JSON-Schema export from our Pydantic models |
| Themes | yes | Not planned (UI lives in desktop, not in runtime) |

## Why our names differ from opencode

- **`edit` vs. `build`** — we ship a third mode (`dangerous-edit`) that
  bypasses approval and policy. Calling the gated default `build` and the
  ungated one `build-dangerous` would make the names ambiguous in chat row
  metadata and composer prefs. Keeping `edit` / `plan` / `dangerous-edit`
  preserves three distinct words for three distinct safety tiers.
- The wire protocol accepts the original names; Phase 2 will add `build` as
  an alias for `edit` so opencode-savvy users can use either.

## Why the eval-based permission system instead of opencode's flags

opencode's per-tool `{edit: "ask"}` shape is simple but not granular —
there's no way to say "ask before writing under `src/`, allow under
`tests/`". Our `PermissionEvaluator` reads `.cairnly/permissions.json` rules
keyed by tool + glob pattern + action, evaluates per call, and supports
sticky decisions ("always allow this in this workspace"). The cost is a
slightly richer config file; the benefit is the granularity opencode users
have asked for in
[opencode/issues/3219](https://github.com/sst/opencode/issues) and similar.
