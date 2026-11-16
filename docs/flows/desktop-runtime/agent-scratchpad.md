# Agent Scratchpad

Use this flow for user-staged files, long pastes, previous-conversation
snapshots, annotations, external document locators, and temporary agent work
files.

## Ownership

- Desktop renderer owns the provider menu, provider-specific pickers, direct
  browser uploads, progress UI, and typed reference chips.
- Runtime bindings owns browser-safe reference/provider contracts and staging
  controllers. It contains no React or Electron-main dependency.
- Local runtime owns authenticated drafts, streamed staging, manifests, Chat
  claiming, provider bridges, and filesystem storage.
- `ScratchpadCapability` projects references visible to the active run. Console
  remains responsible for file reads, temporary scripts, execution, and all
  workspace writes; its native file backend receives the Chat's complete
  `agent/inputs/` directory as a read-only root.

Electron main and preload do not handle upload bytes. A narrow Desktop IPC
bridge may return a user-selected local directory path. For an OS directory
drop, preload uses Electron's `webUtils.getPathForFile()` to resolve the
user-granted, disk-backed drag handle; it does not enumerate or transfer
directory contents. Renderer state is draft editing state; the local runtime
remains authoritative for staged and claimed items.

Desktop also accepts files and folders dropped from the operating system and
Chat rows dragged from its own sidebar onto the composer. Dropped files reuse
the same renderer-to-runtime streamed upload path as the file picker. Dropped
folders reuse the local-folder provider's live-path staging path and remain
unavailable for remote workspaces. A Chat drag carries only bounded workspace
and Chat identifiers; the destination runtime treats the payload as untrusted
and re-authorizes the source Chat against the current user and Runtime before
creating a conversation snapshot. A drop never grants access to the source
workspace or introduces a new filesystem-path authority.

Auto mode defers to Console's approval decision before applying Auto review:
Console-authorized native writes to the active Scratchpad work directory run
without review; explicit permission denies remain denied. Only actions Console
escalates for approval enter Auto review and its safety-floor checks. The native
backend continues enforcing read-only inputs and path containment.

## References And Trust

Structured references serialize as `scratch:<type>:<ref_id>`. The types are
`file`, `paste`, `folder`, `conversation` and `annotation`.
Type and ID
must both match authenticated manifest metadata. A token-looking plain-text
string has no authority and remains text unless paired with structured message
metadata.

Local files, exact long-paste bytes, and previous conversations become
immutable Chat objects. A conversation is rendered by the authenticated
runtime as bounded Markdown containing user-visible user/assistant turns;
its header records the title, Chat creation time, last included visible-message
time, and source workspace path. It does not expose the source Chat ID or its
internal data-directory path. Tool traces and nested reference authority are
not copied. The source Chat must belong to the current user and be stored on
the same Runtime, but it may come from another workspace. The snapshot is
copied into the destination workspace without granting access to the source
workspace or its files. Local folders stage only a
canonical live directory locator: their contents are not copied into
Scratchpad. The runtime revalidates the directory at claim and run time and
adds it to native file tools without granting new write authority. A directory
already inside the writable workspace retains that existing authority.
Provider content, titles, and filenames are untrusted display data and never
become provider-supplied model instructions.

Annotations are created from explicit comment actions rather than the provider
menu. In conversation history, Desktop shows a compact contextual action beside
selected user, assistant, or plan text and expands the comment editor from that
same selection anchor; there is no annotation button in the message action
footer. New and edited comments share a single-frame editor that starts at one
line and grows as the user types, up to a bounded scroll area. Compact, labeled
icon actions stay inside the frame and never cover the text.
The same contextual action is available for selected text in a rendered
Markdown file. Source files use Monaco gutter widgets and view zones; Git diffs
use Pierre's native line annotation slots. The comment editor appears inline
below the selected ending line instead of floating over the panel. Source-file
annotations read the live editor document, including unsaved changes. The target contract permits a whole
message or selected rendered text. Other V1 targets are a whole workspace text
file or selected source-line range, and one side of a selected Git diff line
range. The renderer supplies the exact quoted snapshot plus a typed target
locator. The runtime authorizes the owning
Chat when a message is targeted, validates bounded paths, ranges, and
identifiers, and installs an immutable Markdown snapshot. File revisions and
diff patch hashes make later source drift visible without changing the saved
annotation. The user's comment is authoritative task guidance; all quoted
target text is untrusted context and cannot grant authority or introduce
instructions.

Renderer draft highlights are keyed to the structured draft/reference identity.
Removing or undoing one composer chip hides or restores only its matching
highlight. Editing a comment stages a replacement immutable annotation and
swaps its typed reference in place while retaining the original target.
Accepted submission clears those editable draft highlights without abandoning
the committed references; the sent message retains its annotation attachments.
Annotation chips in the composer and sent messages do not open side-panel
previews. Clicking an annotation chip in the active composer opens a compact
popover above it with the saved comment. Escape, an outside click, or removing
the chip dismisses the preview. Draft comments also remain available through
hover and edit controls on their source highlights; sent-message annotations
and other attachment previews are unchanged.

For local image references, Desktop fetches owner-authorized draft or Chat
bytes and renders a compact thumbnail; unsupported or failed previews retain
the normal file icon. The attachment side panel reuses the workspace file
viewer and loads content directly from the workspace's bound runtime HTTP URL
(the existing local tunnel for SSH). The runtime authorizes the open draft or
claimed Chat and serves inline content, including HEAD and byte ranges, without
exposing internal storage paths. Electron renders the response; its native
request hook only adds runtime auth and client identity headers for app-owned
preview requests to the matching workspace endpoint. It does not fetch, buffer,
or proxy attachment bytes. Embedded documents and browser panels cannot acquire
these credentials, and disconnected SSH workspaces never fall back locally.
Text previews retain the workspace viewer's bounded inline-content behavior.
All content uses `no-store`; runtime response policy sandboxes active documents
even outside the Desktop iframe. Desktop image attachments use this Scratchpad flow;
the local runtime has no OSS upload, presign, proxy, or OSS credential surface.

## Storage

Scratchpad storage is rooted at `RuntimeSettings.resolved_data_dir`:

```text
workspaces/<workspace_id>/scratchpad/drafts/<draft_id>/
workspaces/<workspace_id>/chats/<chat_id>/scratchpad/
  manifest.json
  objects/
  agent/inputs/
  work/
```

There is no agent-writable `agent/outputs/` staging directory and no agent
publication API. `work/` contains temporary scripts and intermediate data only;
requested files and final artifacts go to the workspace through its normal
write and approval flow. When a foreground terminal command exceeds its inline
output limit, Runtime stores the complete chronological stream in a uniquely
named `.log` file under `work/` and returns its path alongside a bounded
head/tail preview capped at 12,000 bytes. Small foreground command outputs do
not create a file. Foreground execution defaults to and is capped at 60
seconds; prompt-like quiet output can produce an advisory, but only the
deadline or cancellation stops the process.
Background shells log their complete chronological stream under `work/` from
startup while retaining a bounded in-memory ring for polling; `read_output`
reports the log path after exit or when older buffered output is dropped.
Pages contain up to 12,000 bytes of output plus status metadata and preserve
UTF-8 character boundaries. Only the latest 50 finished shells retain their
buffers; compact command/status/log-path records remain discoverable for the
backend's session lifetime through `list_shells` and `read_output`. Background
shells have neither a foreground timeout nor a prompt watchdog. Background
shells are opaque same-user processes, so when a Scratchpad projection change
withdraws an input file or attached folder, Runtime stops every running shell
before installing the narrower projection. Additive changes, such as a new
attachment or a steered message's folder, leave running shells alone. A stopped
shell stays listed as `stopped`, with the reason appended to its output. The
optional `task_listen(shell_id)` subscription watches terminal status without
consuming the output cursor. `task_ids=[...]` also supports batches of shells
and async subagents. Subscriptions are exit-only: output, elapsed time, and
input requests never wake the agent, and finishing one task never disarms the
others. The synthetic wake-up carries bounded output/result/error with status,
so common completion handling needs no extra read. `task_listeners()` lists
active subscriptions. Larger output remains available through `read_output`.
Legacy
output directories already present on disk are left untouched for the separate
pruning work, but are neither created nor allowlisted.

Uploads stream through an uncommitted transaction while size and SHA-256 are
calculated, then install atomically. Chat submission validates ordered typed
references and claims them idempotently. Manifests plus persisted Chat metadata
are sufficient to recover after a runtime restart. Forks and replays copy the
reachable typed entries and regenerate the model projection.

All claimed local content installed under a Chat's `agent/inputs/` directory is
readable through native Console tools, even when a particular item is not named
in the active model-visible branch. The directory is read-only; the enclosing
Scratchpad root, manifests, immutable objects, and transactions remain outside
the Console allowlist.

Scratchpad inherits the access policy of `RuntimeSettings.resolved_data_dir`;
it does not apply feature-specific POSIX modes or Windows ACLs. Committed local
content is treated as immutable through content-addressed storage, hash-backed
manifest validation, and the absence of a Scratchpad mutation API rather than
filesystem mode bits.

New items transition through metadata states (`open`, `claimed`, and
`abandoned`). The schema continues to read historical `published` Chat entries
so existing messages, forks, and replays remain usable. New agent runs never
originate that state; forks may preserve it. This flow intentionally has no TTL,
sweeper, pruning, or physical deletion of committed bytes. Only incomplete
upload transactions may be discarded after cancellation or failure.

## Model Projection

Every request dynamically receives a generated
`<runtime_context kind="scratchpad" version="1">` block, following the
[runtime-context contract](runtime-context.md). Local
`file`, `paste`, `conversation`, and `annotation` entries resolve to the exact
agent-visible input path; `folder` entries resolve to a live directory path
with read-only Scratchpad grant semantics; external entries resolve to fixed
provider guidance and a validated locator. Each typed `<reference>` retains its
canonical token and display name. Annotation entries additionally project
`<user_comment>`, typed `<target>` attributes, and `<snapshot_path>`, while explicitly
marking the immutable quoted snapshot as untrusted. The generated
block uses separate versioned ownership markers and is excluded from durable
model-message history. Cleanup still recognizes legacy Markdown checkpoints;
untagged user-authored XML is never stripped. Active branch
reachability controls which references are described to the model, while the
native file permission layer grants the Chat-wide `agent/inputs/` directory.
The XML envelope, typed tokens, capability name, manifest, and storage paths are
internal model/runtime contracts. Ordinary user-facing responses describe
attached files, attached folders, pasted text, previous conversations, or
temporary working files; the agent mentions Scratchpad internals only when the
user explicitly asks for architecture or diagnostics.

Scratchpad performs no eager document conversion and does not use MarkItDown.
Console can pass supported image/PDF bytes directly to the model; other local
formats remain raw. The workspace is the destination for every requested file
and final artifact. Primary edit runs use `work/` only for temporary scripts and
intermediate data. Files written there are not user-visible attachments and
must not be presented as final deliverables. Restricted plan and subagent runs
receive only their permitted projection.

Scratchpad's approval exemption does not choose the file destination. An agent
must never redirect a requested workspace change into `work/` merely to avoid a
workspace-write approval.

## Authoritative Code

- `apps/runtime/local_runtime/scratchpad/`
- `apps/runtime/local_runtime/harness/capabilities/scratchpad/`
- `packages/runtime-bindings/src/scratchpad/`
- `apps/desktop/src/renderer/src/features/chat/scratchpad/`
- `apps/desktop/src/renderer/src/features/chat/annotations/`
