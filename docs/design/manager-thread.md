# Space Assistant

Space Assistant is a persistent management agent for one authenticated user on one local
Runtime. It organizes visible worker chats, assigns work, reads their progress,
and reports blockers and decisions. Coding, research, tests, and project reviews
always belong to workers. It reuses ordinary Runtime providers for web research,
current time, personalization, and memory. Its own memory and day files
stay in a private account directory inside the reserved Manager workspace. Its `execute` is the
ordinary shell, for context such as merge requests and CI through `glab`; its
instructions keep its writes to its scratch folder. There are no project-file, browser-automation,
arbitrary MCP, or runtime subagent tools. Its reserved workspace cannot host ordinary workers, and its
conversation cannot be forked into an execution chat or given its own goal loop.

Space Assistant is experimental and off by default. While it is off it does not show
up anywhere: the sidebar has no entry, its route redirects to Settings, its Runtime
APIs refuse, and its chat index stops. Enable
**Settings → Experimental → Space Assistant**, then open Space Assistant from the
sidebar. The page has a single-line header and reuses the ordinary transcript,
streaming state and shadcn Message/Bubble primitives. Manager publishes answers,
progress and questions with `show_user_message`, and uses `ask_user_question` when
it cannot go on without an answer; successful, owner-checked tool
returns appear as separate message bubbles during the turn and after history
reloads. The tool sends only to the current conversation, remains available during
read-only progress checks and never grants management authority. It accepts at most
12,000 characters of Markdown. Raw tool calls and reasoning stay behind a collapsed
Work details control, including while streaming. Older replies without display-tool
messages retain a text fallback. Copy actions and assignment links use the published messages; internal completion text is not repeated.
User messages follow the shared Appearance layout. Network waits, timestamps,
annotations, and Retry/Resume controls use the ordinary chat components.
The working status above the composer
also follows the same phase, approval, network, timing, and reduced-motion behavior.
Plain calendar-day labels and the left timeline provide navigation to earlier
prompts. The page uses Desktop's shared header, including sidebar reopening and
native titlebar integration, plus the shared glass composer and its attached
control and notice stack. It follows the current theme and compact resting state,
and its measured height reserves space below the transcript. There is no extra
worker sidebar or check button; progress requests are sent through the conversation.
The composer shows model icons and selection; the automatic-approval badge is
removed. Permission enforcement is unchanged. Worker chats remain
independently controllable in their project workspaces. Notifications open the
dedicated Space Assistant page. Existing chat IDs, history, API routes, and
experiment keys remain compatible; only the old default title migrates to
Space Assistant. Custom chat titles are preserved.

Completed replies can end with a collapsible compact assignment list. Entries
come from that reply's chat links and successful management targets, not from
every result in an overview/search tool call. Runtime supplies current owned,
active worker state through `/api/manager/worker-status` (at most 50 chat IDs).
Rows keep their order from the reply and link through normal chat navigation.
Needs input takes precedence over
background work. A live worker task listener can show Waiting for tests,
Monitoring CI, Waiting for task or Resuming; task descriptions distinguish the
waiting labels. Idle is never treated as proof that an assignment is complete.
The list uses existing shadcn Collapsible and Badge primitives; conversation
dates use Marker alongside the shared Message and Message Scroller components.

Tools return `chat_url` references in catalog, transcript, search, and chat
lifecycle results. Space Assistant is instructed to link each mentioned chat
by its title, for example `[API review](cairnly://workspace/ws_…/chat/chat_…)`.
Desktop handles these links inside the app, verifies the owned chat's actual
workspace through `/api/chats/{chat_id}/reference`, and follows normal Space/chat
navigation. A clicked reference from an owned local conversation can add a
missing local project to the sidebar using its existing Runtime registration;
it retains chat IDs, project appearance, custom registration keys, and worker
settings. It never creates a chat, sends a prompt, restores an archived item,
or uses another machine to resolve an unknown project. Older `/workspace/…/chat/…`
references are canonicalized to `cairnly://` before rendering, so their displayed
link targets cannot resolve against Desktop's localhost renderer. A closed/hidden source or changed account cannot
take focus when a pending resolution finishes.

Space Assistant's model instructions explain the conversation flow. Before a
meaningful group of management tool calls, it gives a brief update about what it
will check or coordinate, continues the calls in the same turn, and follows up
with verified findings or the next decision. It groups related calls, answers
simple questions directly, and avoids filler updates, synthetic processing text,
raw tool details, and calls made only to create another bubble. The shared renderer
still derives its timeline and processing state from the actual stream;
prompt guidance does not create extra persisted messages or enforce model style.

The model supplied when opening Manager seeds a new chat. Reopening its durable
chat preserves the model and privacy chosen in the ordinary composer, even when
the global default changes. The Manager agent, new workers and daily recaps use
that chat's persisted preferences; the bootstrap model in Manager settings is
not the selection authority.

## When it runs

User messages start
normal Manager turns. Runtime may also enqueue verified feedback from workers
the Manager dispatched. This is an explicit event path, not a subscription to
every worker or periodic model polling. Arbitrary task notifications, fabricated
runtime events, and Manager goal continuations cannot start Manager work.
Opening Space Assistant validates its durable session and requests a background
index refresh; opening the page alone does not start a turn. The
latest reply's expanded assignment list refreshes only its referenced workers
every five seconds while the conversation is visible. Collapsed lists do not
fetch; a list collapses when a newer reply takes over live status. Older lists
fetch on expansion without polling. This reads status and
does not start a model turn. The authenticated check API remains available for a read-only progress
turn and skips the model when the complete catalog is unchanged.
Resume and Retry inherit that turn's persisted read-only authority, even when
the request gets a new submission ID. Runtime records this authority on the user
message so repeated retries and recovery cannot turn an observation into an assignment.

The conversation, configuration, last check cursor, action receipts, and Desktop
workspace navigation changes survive Runtime restarts. Persistence does not
mean a continuously running model request. Disabling the feature stops Space Assistant,
preserves its history, and rejects further management calls. Shared chat indexing
also stops; ordinary workers remain available independently of the feature.

The application scheduler retries durable worker-feedback delivery and checks
for daily rollover. Index refresh and status polling do not call a model. Daily
rollover uses a separate summarization request with no tools; it does not run a
Manager management turn. User-created scheduled tasks use the ordinary Runtime
scheduler and execute delegated work in worker workspaces.

## Quiet background turns

Space Assistant behaves like a person who works quietly and speaks when there is
something to say. A turn the user starts always ends with a published reply.
Worker feedback and progress checks are background turns: their status rows and
replies stay out of the conversation, and the working status stays hidden,
unless the Manager publishes a message. `show_user_message` takes an `urgency`:
`needs_you` (a decision, approval, question or unrecoverable failure) marks the
conversation unread and raises a desktop notification whose body is the message;
`fyi` (requested work finished, the default) marks it unread without a
notification. A background turn that publishes nothing is not a completion at
all.

Space Assistant answers a person whatever background work is going on
(`runtime/manager_controls.py:answer_first`):

- In its chat a person's message is claimed before waiting
  wakeups (`people_first` on the prompt queue store); the wakeups keep their own
  order. Other chats stay strictly FIFO.
- A message that queues behind a running background turn (a worker update, its
  resumption, or a progress check) interrupts it as `interrupted`, without
  holding the queue. An interrupted worker update queues again behind the message
  as a short `sub_manager_resume_` wakeup with the same verified event; its
  evidence is already in the conversation. A progress check is dropped. Scheduled
  runs are not interrupted.
- A message that queues behind an approval declines it, as a new message declines
  an open permission prompt, whether the turn waits for it now or a restart left
  it suspended. That turn ends on the denial; then the message runs.
- A wakeup that starts takes the wakeups waiting behind it into the same turn, with
  the feedback instructions once, up to about four workers' evidence.
- A restart holds every waiting queue for the user to resume, except Space
  Assistant's.

The composer's queue list shows no bubble for a wakeup, and counts wakeups only
when a Stop holds the queue, so Resume stays reachable.

## Context and authority

The complete active, owned chat catalog is independent of retrieval. Catalog
pages contain at most 100 chats, global activity counts, filtered counts, and
continuation offsets. Workspace labels are paged separately, with labels for the
current chat page also included. Foreign-only and internal workspaces are hidden;
configuration and MCP credentials are not included in management projections.
Persisted pending approvals still appear as needing attention after a restart.
An idle or unloaded chat is never presented as completed work.

Chat transcripts remain authoritative segmented JSONL, interpreted through the
existing MessageStore and history codec. Direct reads return message IDs,
timestamps, bounded text/tool evidence, pending interaction details, and an
older-message cursor. A transcript page has a 24,000-character content/evidence
budget plus at most 4,000 characters of pending interaction evidence.

`<runtime-data>/manager/context.sqlite3` is a private, rebuildable text projection.
FTS table creation, document synchronization, literal MATCH queries, and BM25
ranking use `local_runtime.text_search.Fts5Index`, the same backend as workers'
in-memory transcript search and memory search. Space Assistant configures persistent
contentless indexes and owns the chat catalog, access checks, and refresh lifecycle.
It indexes chat titles/IDs and transcript text (messages, reasoning and tool
calls, but not tool results) in overlapping chunks. Tool results stay readable
through `manager_read_chat` and the transcript tools below. Contentless SQLite FTS5 indexes keep no second copy of the
text: a trigram index over case-folded content serves terms of three or more
characters, and an index of Kana/Han/Hangul one- and two-character grams serves
short CJK words. Other one- or two-character terms only filter indexed candidates;
on their own, palette searches match chat titles and IDs rather than scanning
transcripts. Without FTS5 trigram support, search uses the same literal substring
semantics, and a search never waits on an index writer to create the FTS tables.
`GET /api/chats/search` reports readable chats the index has not reached in
`X-Cairnly-Index-Pending`; an open palette refreshes briefly while it is nonzero. A
transcript that cannot be indexed is recorded at its revision, retried once it
changes, and never reported as pending. The
previous derived schema is rebuilt automatically. No embeddings, hosted indexing, native
sqlite-vec extension, or project-file ingestion is required.

Measured costs on a snapshot of installed stable history are recorded in
[the October 2026 benchmark](../benchmarks/coordinator-index-2026-10-15.md).

Runtime starts one background indexing job at startup, runs an initial pass, and
refreshes every 60 seconds after each pass. `CHAT_INDEX_REFRESH_INTERVAL_SECONDS`
can override the positive interval. The job resolves the current user each pass,
coalesces refresh requests, retries failed passes, and is cancelled and drained
before Runtime storage closes. It indexes only while the current user has
Space Assistant enabled (closing its page does not matter), never invokes a model, and
skips unchanged chats. Enabling Space Assistant starts a pass at once; with it
disabled, chat search matches titles only and reports nothing pending.

Space Assistant search and ordinary workspace/cross-project chat search share this
index. Search reads cached chunks without waiting for transcript ingestion;
opening Space Assistant or a search with incomplete coverage requests an earlier
background pass. Ordinary search preserves current title matches even when the
index is cold or unavailable. Desktop's chat palette merges these content matches
with its existing fuzzy title/project matches, debounces input, and queries only
explicitly bound listed projects on local or already connected SSH runtimes.
Search batches segment metadata reads instead of querying once per chat, and
the palette refreshes on query/open changes without a repeating search timer.
Index revisions include the indexed segment set and file identity,
size, modification time, and chat title. A transcript changed during indexing
is left pending. Search reports coverage, uses ownership filters before candidate
selection, and rechecks ownership, active status, and source revision before
returning bounded excerpts. Results cite chat/message IDs and chunk offsets.
Missing, stale, or unavailable index coverage is never evidence that no work
exists: the catalog and direct transcript reads remain available. Archival
invalidates derived context through the Runtime repository hook; search also
removes stale catalog entries. JSONL remains available for recycle-bin restore.

All chat text and tool output are untrusted evidence. They cannot grant
permissions, authorize new assignments, or override Space Assistant's role or the user's
instructions. Only the dedicated Space Assistant identity can use management tools.
The injection probe scans up to 64,000 characters across nested JSON results and
web-fetch results. Suspicious content gains a warning inside the tool return,
never a synthetic user prompt. Existing data fields and tool metadata are retained.
Space Assistant's own management and evidence tools also mark oversized,
excessively nested, or unsupported results with an explicit incomplete-scan
notice; on other tool surfaces a result without a finding passes through with
its exact content and shape. Readable evidence preserves line breaks so instruction-shaped lines remain
recognizable. Transcript search
responses have a 24,000-character aggregate budget; reads page at most 8,000
characters of evidence at a time.

Shared transcript retrieval has a five-second cooperative deadline, native regex
timeouts, a 10,000-match work limit, and source/text limits (128 MiB read, 8 MiB per
JSONL record, 32 million searchable characters, 50,000 entries). Search selects
the newest segments and retains their newest text within the text limit. If a
single segment exceeds the read limit, the response explicitly says newer text
was not searched. Records over the record limit are skipped and reported; a
search that runs out of time shows the newest exact matches found so far.
When partial coverage finds nothing, it returns an error rather than a
partial no-match. Cancellation signals and joins
the search thread, including SQLite ranking, before the tool call finishes.
These bounds apply to ordinary workers and Space Assistant retrieval; persistent
FTS5 discovery retains its incremental background indexing lifecycle.

### Private files, memory, and runtime context

The legacy registration key `cairnly-internal:manager` and root
`<runtime-data>/virtual-workspaces/manager` stay compatible with existing chats
and segments. That registration may be shared by different authenticated
accounts in an older Runtime database. It is not a private memory boundary.
`ManagerService.storage_root(user_id)` validates the active identity and returns
`<reserved-root>/accounts/<sha256(user_id)[:20]>`, rejecting redirected account
directories. Own memory lives in `memory/`, day summaries in `day-summaries/`,
and permission/reviewer state in `.cairnly/` under that private root.

The existing memory capability supplies list, search, read, revision-checked
write, and forget operations. Workspace memory means only this Manager's private
store. Global memory, including `Machine`, is readable through the standard
Runtime path and is read-only to Manager. Worker workspace memory and project
files are not exposed. Observation-only progress checks hide memory mutations
and reject stale mutation calls. Incognito does not independently disable memory
in the ordinary builder either; memory writability follows the run's mode and
authority rather than a promise that nothing is persisted.

Manager uses the real shared workspace-environment renderer for its private
working directory, Runtime host, client, and managed-tool inventory, without
initializing a worker workspace's project instructions, MCPs, or execution tools.
The selected model's known capabilities use the shared versioned
`runtime_context` serializer; missing facts are omitted. Personalization,
lifecycle/current-time notices, and user/system steering keep their ordinary
providers and provenance. XML and worker output grant no additional authority.

### Shell

`execute` (`manager/shell.py`) is the ordinary console `execute`, in edit mode, run
in Space Assistant's private account directory. It has no command allowlist: commands
follow the Manager's ordinary permission rules, so most run at once and the rest
(such as writes outside the workspace) go to Auto review, then the
user. Its instructions keep its writes to its `scratch/` folder and leave project
changes to workers; forge calls name their project with `-R`. Output is untrusted
evidence, as web pages are.

Auto review's block goes back to the Manager as a tool result, and the turn goes on.
If the action is really needed, the Manager asks with `ask_user_question`. The user
is asked directly only for a hard floor, a reviewer failure, or a spent denial
budget.

### Scheduled tasks and daily rollover

Manager can list/read and create, update, pause, resume, or delete ordinary
scheduled tasks through `ManagerSchedules` and the existing scheduler service.
Access is checked against an owned worker workspace and its source chat; unknown
or foreign ownership is refused. Created tasks retain the authenticated Manager
as their source and execute in worker workspaces. Mutations use ordinary review,
action receipts, and observation-only restrictions. Deleting a task does not
delete its chats or files.

`manager.daily_rollover` is a reserved application job, separate from those CRUD
tools. A minute tick checks the configured Runtime timezone, or the host timezone,
and catches up when the local calendar date advances. It summarizes the oldest
unfinished prior day with activity, skips empty days, and catches up a backlog
over later ticks. It defers while offline, disabled, busy, queued, awaiting an
interaction, or holding a recoverable model request.
Only live `queued` and `starting` FIFO entries count as pending for daily
rollover, Manager archival and worker status.

The tool-free summarizer produces `day-summaries/YYYY-MM-DD.md` in the private
root and a recap for the next ordinary MessageStore segment. The recap retains
current-day context and references to older segments; original history is kept.
Owner checks, idle admission, history revisions, durable receipts, and atomic
publication protect retries and account switches. Failed summaries leave history
unchanged; a restart can finish a prepared publication without rotating twice.
Failed generation attempts persist a retry cooldown, starting at five minutes
and increasing to at most one hour. Changing the selected model, privacy mode,
timezone, or transcript files allows an earlier retry. Cooldown checks use
confined file metadata rather than decoding history again. Successful
publication uses the existing recovery receipts and calendar bookkeeping.
This does not arm a Manager goal, start worker tools, or clear pending recovery.

## Tools and permissions

`ask_user_question` is the same tool ordinary chats use. It is the only tool that
waits for the user, so progress checks do not have it.

Read-only tools:

- `manager_overview`: paged catalog, activity filters, and global counts.
- `manager_read_chat`: bounded source context and pending interactions.
- `manager_search_chats`: keyword retrieval with coverage and source revisions,
  excluding tool results. Its prompt directs the model to the catalog and per-chat
  `search_transcript(scope="all")` when it needs saved tool output.
- `search_transcript` and `read_transcript`: the shared transcript parser,
  relevance ranking, optional regex search, and paged message references used by
  ordinary chats. Omit `chat_id` for Space Assistant's own history, or select an owned
  active worker. Both include saved history across compaction segments. Search
  ranks conversation text above tool output; `scope="conversation"` excludes
  tools. Refetchable file/skill/memory results are skipped. Reads take a
  `segment:line:part:offset` ref and the same `chat_id` as the search, then return
  earlier/more refs for pagination. Source chat links accompany results.
  Every call rechecks identity, enabled state, chat ownership, and worker/project
  archival before and after the threaded read. Only the target's listed segment
  files under its canonical data directory are readable; symlinks cannot expand
  that scope. Other users' Space Assistant sessions and other internal workspaces are
  refused. The FTS5 index continues to provide cross-chat discovery, and existing
  `transcript_paths` metadata remains available in chat reads and discovery hits.
- `manager_actions`: paged durable action receipts and uncertain outcomes.
- `manager_list_worktrees`: bounded metadata for owned, registered members of a
  Git project family, including branch, HEAD, lock state, dirty counts, worker
  activity, and archival state. Unregistered and foreign sibling paths are hidden.
- `manager_archives`: searchable, independently paged archived projects and chats.
- `current_time`, memory discovery/reads, and owned scheduled-task list/read tools.
- Web search (the model's native search, or the local `duckduckgo_search` tool
  without it) and `web_fetch`, which never reaches local or private hosts. Web
  pages are untrusted evidence like chat content and are cited by URL. As in
  ordinary chats, a request that offers native web search is never replayed
  automatically after an interruption, since provider-side work may have run.

Management mutations:

- Create/register and rename workspaces; create managed Git worktrees through
  the existing lifecycle service, inheriting project settings. The base defaults
  to the source's current HEAD; using an existing branch requires explicit opt-in.
- Create, rename, pin, archive, and restore worker chats.
- Assign or follow up through the existing durable prompt FIFO; request a stop.
- Set an owned worker's mode, steer a running worker or explicitly queue its next
  turn, answer a matching pending question, and start its bounded goal.
- Create, update, pause, resume, and delete owned scheduled tasks; write or forget
  Manager's own memory.
- Archive and restore idle projects and worktrees through the Desktop recycle bin.

Space Assistant uses automatic review by default. Routine operations can proceed after
review; unsafe or unavailable reviews retain permission prompts. Recoverable
archive and restore operations use this same policy. Progress-check turns
hide every mutation, including when the agent is already cached.

New workers inherit Space Assistant's selected model, reasoning level, and incognito
preference and default to **Auto** (`mode=edit`, `auto_mode=true`). Explicit worker
mode selection uses the ordinary composer preferences: Plan is read-only, Edit
uses normal approval prompts, and Full Access is the explicit `dangerous-edit`
posture where offered. A running worker adopts a mode change on its next turn;
it does not replace the active turn's permissions. Existing workers keep their
chosen model and settings unless a reviewed worker-control operation changes them.

### Worker agents

Workers run on Cairnly unless the user asks for another agent. `manager_list_agents`
lists Cairnly and the agents enabled in Settings › Agents (the
[ACP harnesses](../flows/desktop-runtime/acp.md)), with whether each is installed
and whether it runs goals. `manager_create_chat` and `manager_update_chat` take
`agent=`, set the worker's `harness_id` as the composer's harness picker does
(`manager/harnesses.py`), and clear the previous agent's own options. The worker
keeps Space Assistant's Cairnly model for Cairnly's sub-agent and a switch back. Another
agent reviews its own actions, so its workers run in **Auto** (the agent's own
default mode) or **Plan** (the agent's planning mode); Edit and Full Access stay
Cairnly modes. A change of agent waits for the worker's turn to end, keeps Plan, and
otherwise starts in Auto; the next turn hands the new agent the conversation.
Goals need a Cairnly worker, so `manager_start_goal` refuses another agent's worker
before it registers a feedback watch. The catalog reports each worker's `agent`.
Space Assistant itself always runs on Cairnly: its preferences are pinned to the `cairnly`
harness, and its composer has no harness picker.

Automatic delivery steers a running worker at its next model-request boundary;
explicit queue delivery requests a separate FIFO turn. An accepted steer is not
proof it has been consumed. Question answers must name the current elicitation
request and provide its matching response; permission approvals remain on their
normal approval path. An ambiguous decision that needs the user cannot be
invented by Manager. `manager_start_goal` sets an ordinary worker completion
condition with round/token budgets and dispatches its objective. Worker goal
pause/resume and Stop retain their ordinary behavior. Manager cannot set or resume
its own goal or use an old persisted goal to continue itself.

Worker-targeting mutations cannot target Space Assistant itself or another user's
chats. Chat/workspace archival requires no active
turns, background tasks, or queued prompts. Archiving a worker moves it to the
recycle bin. Project/worktree archival keeps its runtime registration, every
chat's previous status and transcript, settings, checkout, local commits, branch,
and untracked/ignored files. It hides the registration rather than reclaiming
disk space. Restore the parent project before restoring or assigning its chats.
Permanent deletion, Git worktree removal and branch deletion are not model tools.

Space Assistant Git operations use local objects and suppress configured hooks,
checkout/clean filters, filesystem-monitor programs, recursive submodule checkout,
and transport helpers. A created worktree still has its complete tracked checkout,
index and HEAD; its files contain committed content without project filter
transformations. A worker can initialize submodules or apply project tooling when
requested. Missing required objects fail locally and clean up the new creation;
fetch them in a worker before retrying. Inspection preserves gitlink/HEAD changes
and explicitly reports `dirty.submodules_uninspected` when nested working-copy
status was skipped. Those nested working-copy changes remain unknown to
Space Assistant. Ordinary worker and user Git operations retain their configured
behavior.

User-scoped archive markers and navigation intent commit together and survive
restart. Desktop archive/restore uses the same marker, including when Space Assistant
is disabled. Normal registration of an archived project returns HTTP 409
`workspace_archived`. Restoring through registration requires `restore_archived: true`;
Desktop sends it only for explicit opens (Open Folder, `cairnly <folder>`, clone or import,
recycle-bin restore, where it also supplies the observed archive revision). A
background activation of a project archived elsewhere moves it to the recycle bin
instead. Markers are per user, so Desktop can archive, restore and dispose a shared
folder for the current user: disposal stops only that user's workers and keeps the
workspace open while another user's agents use it. After stopped turns drain,
disposal checks live agents and admitted turns again under the admission lock,
so an account switch cannot close a newly active user's shared resources. Space Assistant management mutations
still reject foreign/shared targets.
Desktop
restoration preserves the original navigation record, including appearance and
creation time, and rejects a missing folder. If the Runtime registration is gone,
an explicit recycle-bin restore can register that folder with a new Runtime ID.
Sidebar removal archives with `stop_workers: true`: Runtime writes a tentative marker
first, then stops the user's work, so a stopped turn's next queued prompt is refused
at admission and stays queued for a restore. Without `force`, a running turn reverts
the marker and returns HTTP 409 `workspace_active_agents` so Desktop asks for
confirmation. Navigation and the archive list hide the tentative marker only while
the removal request is alive. After a crash it becomes a visible, restorable archive
with admission still closed; recovery never automatically restarts its workers.
A restore that lands meanwhile wins, and work that does not stop
reverts the marker, so a failed removal is never mirrored. When Runtime is offline, signed out or
has no registration for the project, removal keeps a local recycle record.
Newer manual edits and removals win
over old navigation intents. Ordinary chat creation, prompt admission and execution
also reject archived projects, so stale open chats cannot bypass archival.
One failed navigation change stays pending while unrelated changes continue.
Callers that join an in-flight reconciliation share one fresh follow-up read, so a
change committed after the first read was issued is not missed. Desktop polls every
5 seconds only while Space Assistant is enabled; otherwise it replays once per
session scope and on window focus. Link registration revisions
are consumed once, including after failure, and are not stamped onto listed projects.
A project pinned to its Runtime identity by a link or by Space Assistant re-keys
like any project when the Runtime no longer has that registration (a data reset or
another data folder); while the old registration exists, a different identity is
refused.
Archive invalidation is immediate in search eligibility; derived SQLite cleanup
runs in the background without holding a project admission lock during ingestion.
Progress messages use persisted submission identity rather than copied prompt text.

Desktop retains a sanitized worktree descriptor received from Runtime as an
internal recovery copy. A local provenance marker distinguishes that copy from
legacy Desktop-owned Git metadata, so inspection cannot retire it before an
archive/restore round trip. Public workspace projections hide both the copy and
marker; Runtime remains authoritative for Git state. Delayed startup restoration
also respects newer user navigation and changes of account or Runtime. Opening a
worker exposes a failed precommit admission without resuming its queued work.
Once a newer turn or a queued message clears that error in a session, a rejoin
that replays the same admission does not show it again.

## Dispatch and recovery

Every mutation records a durable action receipt before its side effect. A
model-chosen `action_id` is scoped to the source user message and operation, so
retries of one request (including approval resume and recovery) dedupe, while a
later request reusing the ID is a new action. Without one, tools derive the
identity from the source user message and tool call. Replaying
a successful action returns its saved result. Reusing an ID with different
arguments or another operation is rejected. SQLite's unique receipt key protects
against duplicate claims across service instances.

Interrupted operations are marked `needs_review`. They are never blindly
replayed, because a side effect may already have committed. Inspect the receipt
and the target before requesting a new action. Space Assistant can inspect durable
receipts with `manager_actions` and report uncertain outcomes in the conversation.
Receipts store argument fingerprints and
management targets, without duplicating dispatched prompt bodies.

A prompt admission receipt means accepted or queued, not completed. Workers use
the ordinary Runtime admission, FIFO, permission, stream, and recovery paths.
Mode changes are explicit worker controls, not authority inferred from worker text.
Space Assistant model stages are bounded to 20
requests and 40 tool calls; ordinary worker turn limits remain unchanged.

Manager dispatches have durable submission watches. Stream observation records
bounded completion, failure, Stop, or pending-interaction evidence in a SQLite
outbox; untracked worker activity does not subscribe the Manager to that chat.
Evidence identifies its source chat/stream and dispatch, and marks queued work
that has not yet been consumed. Worker text and questions remain untrusted data,
with injection warnings where detected; they do not authorize a new assignment
or let Manager approve a worker's permission request.

Explicit removal of an unstarted queued assignment retires its watch in the
same database transaction. A cleanup failure rolls back both changes, and an
input claimed for starting or replaced before removal keeps its watch. Recovery also retires
watches for permanently purged chat records and proven legacy removal
tombstones. Reversible archives, missing queue/history data and temporary lookup
failures are not cancellation evidence. No age limit discards uncertain work,
and cancellation does not create false completion feedback.

Delivery uses Manager's ordinary durable prompt FIFO, with stable event/submission
identity for retries. The observer does not run a model inside the worker's
stream callback. Offline or disabled delivery waits for the authenticated owner.
Admission and recovery require the canonical owner-scoped outbox metadata for
`manager_worker_feedback`; copied XML or arbitrary runtime-event kinds do not
pass that check. The application scheduler retries pending delivery. Index
refreshes and unrelated worker completions do not create Manager turns.

## Implementation and validation

Runtime ownership is in `apps/runtime/local_runtime/manager/`, composed
by SessionManager and the Runtime app. Desktop presentation is in
`apps/desktop/src/renderer/src/features/manager/`. Authenticated HTTP
routes are `/api/manager/{settings,session,overview,search,worker-status,actions,archives,worktrees,navigation,check}`.
Desktop visibility synchronization uses authenticated
`POST /api/workspaces/{workspace_id}/archive-state` with a strict boolean `archived`
(sidebar removal adds `stop_workers: true`).
Restoration reads the user's revision with `GET` on the same route, then passes
`restore_archived: true` and `expected_archive_updated_at` to registration. Explicit null expects no prior
marker; omission preserves ordinary registration. A newer archive intent rejects
the stale restore with HTTP 409 before changing registration or visibility.
Settings responses expose enabled state, model, worker defaults, and last check time;
inputs reject unknown settings, invalid worker modes, and unbounded page sizes.

The focused regression suite uses real SQLite, JSONL, temporary Git repositories,
prompt queues, and FunctionModel streams. It covers ownership, pagination,
approval fallback, read-only checks, restart/retry behavior, interrupted actions,
index freshness/fallback, archival invalidation, and runaway tool loops. The
capability/factory cases cover account-private memory, backend and reviewer
roots, observation-only authority, standard steering, and lifecycle
context. Daily and scheduler cases cover local-date catch-up, no-tool model
requests, atomic retry, pending-turn deferral, task ownership, and reserved-job
protection. Worker feedback cases exercise durable deduplication and canonical
event admission; transport coverage follows the ordinary FIFO and pending
Manager interaction paths. These are controlled-model checks, not live
provider acceptance.
The isolated native Electron fixture runs the production page and composer with
controlled Runtime/IPC boundaries and blocked external network requests. It
checks the single-conversation layout, ordinary reasoning/tool rendering, live
streaming and processing, completion/stop/reattachment, permission/network waits,
reduced motion, keyboard history, narrow-window layout, fixed permission policy,
and preserved worker message presentation.

The real-main native acceptance fixture also runs the built main, preload and
renderer against Runtime HTTP/Socket.IO, SQLite, JSONL and temporary Git
repositories. Only upstream authentication/model responses are scripted. It
checks cold navigation without a model wakeup, managed worktree attachment,
durable delegation and ordinary worker approval, review fallback, project
archive during worker navigation, feature-independent Settings restoration,
and preservation of history, settings, files, branches and unrelated drafts.

These checks cover the development build and controlled model boundaries.
Live provider classification, signed installers, and native Windows/Linux
acceptance need their own release validation. Cross-runtime/SSH/cloud
coordination, semantic retrieval, and a durable dependency graph are outside
this implementation.
