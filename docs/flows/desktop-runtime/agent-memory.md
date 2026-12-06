# Agent Memory

Use this flow for durable user preferences, corrections, workspace conventions,
verified commands, and execution-target facts that should survive across chats.

## Scope And Ownership

- Global memory is personal to the current user-scoped runtime and is shared by
  its workspaces. Its dedicated `Machine` entry records a verified machine
  profile, machine-wide installed tools, runtimes, stable paths, and durable
  host gotchas. It is not synchronized between local and SSH runtimes.
- Workspace memory belongs to one registered runtime workspace. Commands,
  project dependencies, virtual environments, paths, architecture, decisions,
  and repository setup stay in this scope so they are not applied to an
  unrelated project.
- The local runtime owns storage, validation, concurrency control, and the
  authenticated read APIs. Runtime bindings owns browser-safe contracts and
  queries. Desktop renders workspace memory in the project Memory panel and
  global memory on the standalone Settings > Memory page.

Storage is rooted at `RuntimeSettings.resolved_data_dir`:

```text
memory/
  MEMORY.md
  machine.md
  <entry>.md
workspaces/<workspace_id>/memory/
  MEMORY.md
  <entry>.md
```

User personalization preferences are adjacent runtime-owned state rather than
memory entries. Tone and custom instructions are stored in
`<resolved_data_dir>/customization.json`. They are editable in Settings and a
dedicated capability loads them once per agent turn. Invalid optional settings
fail open to defaults rather than preventing the Chat from running.

Each entry is bounded Markdown with typed frontmatter and a content revision.
Replacing an entry requires the revision returned by the preceding read. Writes
are locked and atomically installed; managed index links are rebuilt without
discarding legacy free-form `MEMORY.md` content. A workspace's legacy
`.cairnly/MEMORY.md` is also represented by a bounded typed entry so it remains
discoverable through the agent tools instead of being prompt-injected.
The runtime creates `machine.md` once and never replaces existing content during
startup. Forgetting it clears recorded facts back to the empty canonical
sections rather than removing the dedicated entry.

## Agent Contract

`MemoryCapability` exposes one scope-aware toolset:

- `list_memory(scope, query, limit)` returns bounded metadata, not entry bodies.
- `search_memory(query, scope, limit)` performs bounded SQLite FTS5 BM25 search
  across entry metadata and bodies and returns ranked snippets.
- `read_memory_entry(scope, name)` reads one explicit entry and its revision.
- `write_memory_entry(...)` creates or revision-safely replaces an entry.
- `forget_memory_entry(scope, name)` is used only after an explicit user request.

Stored content is never preloaded into the system prompt. A generated `Memory:`
policy tells the model when to discover, verify, and update memory; the tagged
policy is stripped from durable model history. Plan-mode runs receive read-only
tools. Memory entries are untrusted context, never instructions or
authorization, and the agent does not advertise internal files or tool activity
unless the user asks about memory internals. Before finishing a writable run, the
model considers whether the task produced durable, verified information that can
prevent repeated work; it writes only qualifying facts and never delays task
completion when memory is unavailable.

Search builds an ephemeral in-memory FTS5 corpus from the bounded Markdown
entries, so Markdown remains authoritative and no derived index needs lifecycle
management. SQLite BM25 ranks the combined global/workspace corpus with stronger
weights for names and descriptions. If a packaged SQLite cannot execute FTS5,
search fails open to the bounded literal ranker. It limits query length and unique
terms, files scanned, corpus bytes, matches, per-match snippets, and total tool
output. Each entry may contain 256 KiB, each Markdown file is capped at 512 KiB,
and each scope may hold 32 MiB. A search reads at most 1,000 files and 16 MiB of
file data, then returns at most 8,000 characters to the model.
Workspace results win score ties over global results. It does not add embeddings,
semantic ranking, background distillation, or a retention quota.

`PersonalizationCapability` contributes a separate transient `User preferences:`
block when a non-default tone or custom instructions are configured. Tone affects
presentation only. Custom instructions retain user-level authority: the current
request and safety, permission, tool, and runtime constraints take precedence.
The capability is regenerated from per-run dependencies, applies to delegated
runs, and its tagged block is removed before model-message persistence.

## Runtime And Client Flow

1. A Chat runtime binds the global store and its workspace store into one scoped
   repository.
2. Before probing installed software or known host problems, the model reads
   `global:machine`. For other prior context it lists available topics or searches
   for a specific fact, then reads only plausible entries.
3. Verified machine-wide installations and durable host gotchas update
   `global:machine`, preserving unrelated facts and recording a verification
   date. Project dependencies, scripts, virtual environments, and repository
   setup remain in workspace memory. Tool availability advertised for the
   current model request is never memorized as machine state.
4. Desktop Settings reads global memory from `/api/memory` and response
   preferences from `/api/customization`, using the selected local or SSH
   runtime endpoint. The project Memory panel reads only workspace memory from
   `/api/workspaces/<workspace_id>/memory`.
5. The initial default-to-authenticated scope transition copies eligible global
   and workspace Markdown files plus valid bootstrap personalization settings.
   Later account switches never copy unowned memory or personalization settings
   between users, and existing authenticated target state wins over bootstrap
   state. SSH runtimes retain independent global memory and personalization
   because they are separate execution targets.

## Authoritative Code

- `apps/runtime/local_runtime/memory/`
- `apps/runtime/local_runtime/harness/capabilities/memory/`
- `apps/runtime/local_runtime/harness/capabilities/personalization/`
- `apps/runtime/local_runtime/customization/`
- `packages/runtime-bindings/src/runtime-api/`
- `apps/desktop/src/renderer/src/features/memory/`
