# Goal mode

A goal is a completion condition the user sets once. Cairnly keeps taking turns
toward it without being prompted each time, and stops when a second model
confirms the condition holds, judges it unreachable, or a bound is hit.

Auto mode and goal mode answer different questions and compose: auto mode
removes the per-*tool* prompt inside a turn, goal mode removes the per-*turn*
prompt. Neither implies the other. A goal does not change the permission mode,
so a goal in Ask Permission still stops at approvals — which is the right
default even though an unattended run wants auto mode as well. A goal that
stops at an approval waits there for the user, however long that is: a waiting
approval spends nothing, the indicator says what it is waiting for, and no
timer pauses the goal or answers for an absent user. Agent questions are the
exception: a goal's turns always use the question-timeout setting (Settings →
Auto mode), whether or not Auto mode is on, because a goal run is unattended
either way. With the setting on, an unanswered question gets the "user is
away" result after the chosen wait and the run carries on; with it off, the
question waits too. The goal gets only the timeout, not Auto mode's
permission behaviour.

`docs/flows/goal-mode.md` is the implementation: the files, the data and the
control flow. This is why it is shaped the way it is.

## What this takes from where

Three published implementations and one parallel one inside this repo. Each
contributed something different, and the places where Cairnly deliberately differs
are as load-bearing as the places it agrees.

| | Theirs | Cairnly | Why |
| --- | --- | --- | --- |
| Evaluation contract | met / not yet / impossible, each with a reason, after every turn (Claude Code) | same | It is the right contract. The reason doubles as the next turn's instruction. |
| The judge's model | the configured small fast model, Haiku by default, overridable with `ANTHROPIC_DEFAULT_HAIKU_MODEL` (Claude Code) | the chat's own model | The chat's model carries the chat's privacy mode, so an incognito goal stays in the incognito catalog. A fixed cheap judge would need its own catalog entry and its own incognito story. The cost is real and is the strongest argument for changing this later. |
| The seam | a session-scoped Stop hook (Claude Code) | the turn boundary in the session layer | Cairnly's hooks are `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and `SessionEnd`; there is no `Stop`. Adding one just to carry goal mode would put a user-extensible shell-out on the path of a loop that has to be reliable. A `Stop` hook can come later for people who want their own evaluator. |
| Where the objective lives | a structured record against the thread, not a chat message that drifts out of context (Codex) | chat metadata, through the store's merge path | Same conclusion. The one thing that must outlive a long run is the definition of when it ends, and compaction must not be able to drop it. |
| Terminal states | pursuing / paused / achieved / unmet / budget_limited (Codex) | active / paused / blocked / complete | Near enough. Codex gives budget exhaustion its own state; we fold it into `paused`, because nothing has said the goal is unreachable and the affordance a user wants there is resume-with-more-budget, which we have and Codex does not. |
| Budget exhaustion | a **soft stop**: the turn finishes and the agent writes a progress report (Codex) | adopted — the cap spends its last turn on a handover | A run that goes quiet at the cap leaves half-finished work with no account of it, and the next person has to rediscover the state from the diff. |
| The cost bound | **tokens**, with live budget metrics in context (Codex) | rounds (24) **and an optional token budget** | A round count alone is a poor proxy — rounds vary wildly in cost. Both bounds now apply: rounds are the default so a goal set with no thought still terminates, and `max_tokens` is the bound a user who cares about spend can set. Spend is measured against the chat's cumulative usage at the moment the goal was set, so the budget means "this goal", not "this chat". |
| Changing the goal | an `update_goal` tool the model can call (Codex) | **no tool; direct user action only** -- the strip's edit dialog changes the condition, turn limit and token budget in place | An agent that can set its own completion condition can authorize its own indefinite work. This is the one place Cairnly refuses to follow a published design. |
| How a round reaches the model | the continuation as the next user turn (Claude Code) | **runtime context**: a `<runtime_context kind="goal">` envelope on a model-only runtime event | A round is the Runtime talking, not the user. As runtime context it stays in the model's history, auto review does not mistake it for the user's authorization, and the transcript shows a status line instead of a message nobody typed -- the same channel task wakeups and steered messages already use. |
| Stop | interrupting pauses the goal (Claude Code) | adopted -- Stop pauses an armed goal, including between turns | Stop is the user's answer to "keep going?". A stopped turn is not judged: it is not evidence of anything. |
| Work in flight | skip the evaluation while a subagent or a background shell is running (Claude Code) | adopted — the round is deferred and the loop returns | A detached `make test` holds the result the condition is usually about. Judging before it lands reads a transcript missing the evidence the goal names, and that `not_yet` reason becomes the next turn's instruction: the run talks itself in a circle around work already in flight. |
| The command surface | `/goal [condition|clear]`, with `clear`, `stop`, `off`, `reset`, `none`, `cancel` as aliases, and a bare `/goal` for status (Claude Code) | the same six aliases, the same three forms, plus leading `--rounds N` / `--tokens N` | Taken from the published syntax rather than guessed, so a user who read Claude Code's docs finds the same command here. Pause and resume are additive: they are buttons on the indicator and routes on the API, not subcommands, because Claude Code has none. The flags are additive too: they set a goal's own round cap and token budget, or, with no condition, edit the current goal's. |
| Repetition | count consecutive identical tool calls, nudge at 3/5/8, never block (DeepSeek) | **not adopted** | Tried as a hard stop and removed; see *Progress, and what is not counted as stalling* below. |
| Per-round history | each round starts a fresh agent with zero history (DeepSeek) | the conversation continues | Cairnly's compaction already bounds a long run's context, and a fresh agent each round would discard the working state the next round needs. The restart loop is the right answer for a harness whose rounds are independent; goal rounds are not. |

### What came from the parallel implementation

!832 solved the same problem independently and solved four parts of it better.
All four are in:

* **The verdict is a schema-checked tool call** through `side_calls.ask_structured`
  — the path the chat titler and the auto-review verdict already take. The
  first version here regex-matched JSON out of free text, which is a guess at
  the model's intent where a validated schema, one retry and a 20-second bound
  were already available.
* **The evidence is shaped, not dumped.** Not the last forty messages raw, but
  the earlier prompts trimmed, the reply's *final answer* rather than the
  working text between tool calls, and the turn's tool activity.
* **A consecutive-failure counter.** Every evaluator failure resolves to
  `not_yet`, which means without this the run cannot tell a broken judge from
  an unfinished goal: it would spend all 24 rounds being handed the
  evaluator's own error as its next instruction.
* **The evaluator's instructions say the hard part out loud** — an agent's
  promise is not evidence, work-in-progress text is not a result, prefer
  `not_yet` when unsure.

Two parts were not taken. Its goal writes are read-modify-write on the
assumption that only one writer exists, which holds until a second window is
open; Cairnly keeps compare-and-set on `{id, revision}` so a stale write is
refused rather than applied. And it persists whether the loop is running,
which would mean a restart could resume unattended work with nobody watching;
Cairnly keeps *armed* in memory, and brings an interrupted run back only when a
client opens the chat -- see **Resuming on attach** below, which is a reader
being present rather than a flag on disk.

## Progress, and what is not counted as stalling

The failure mode that looks like progress to the obvious implementation is a
model that answers the evaluator every round without touching anything — a
conversation with its own judge. Counting *work* rather than turns catches it:
`used_tools` comes from `tool_call` events on the turn, and three rounds without
one pause the loop.

A repeat check sat beside it for a while: each round stored a signature of its
tool calls, names and arguments, and a round matching the previous one counted
as no new work -- DeepSeek's harness counts identical consecutive calls for the
same reason. It was removed, for three reasons:

* **It caught little.** The signature covered every call in the round, so any
  round that edited something before re-running a command read as new work. It
  fired only on a literal replay, which the round cap already bounds.
* **It stopped the right behaviour.** A goal that watches something -- CI on an
  MR, a deploy -- polls the same status command every round, and three
  identical polls paused it as stalled.
* **It cost more than it caught.** The signature carried the round's full tool
  arguments, file bodies included, in the record -- written into the chat row
  every round and returned with every chat summary.

A run that repeats itself is bounded instead by the round cap, the token
budget, the evaluator's reason shown each round, and Stop. Claude Code's goal
mode has no repeat check either.

## The evaluator, and the direction it fails in

It judges only what the transcript shows and calls no tools, so a condition
has to name evidence the agent's own output can produce: "the tests pass"
works, "the code is clean" cannot be judged by anything.

Its reason is surfaced every round, because the reason steers the next one. An
evaluator that has fixated on a wrong idea would otherwise drive the run
silently — the failure mode Anthropic's automated-auditing work documents for
auditor models, along with context exhaustion (hence the bounded evidence) and
blindness to anything subjective (hence conditions that must name evidence).

**It can never answer `met` by accident.** A model that is unavailable, an
answer that does not fit the schema, a verdict outside the three, a timeout, an
exception — each resolves to `not_yet`, marked as a failure so the loop can
count it. A broken evaluator keeps the user in the loop; it does not get to
declare success. The tests assert this one case per failure mode, and each is
mutation-checked: reverting the fix fails a test.

One consequence worth stating because it is not obvious: the evidence channel
that separates work from a *claim* about work is the tool activity, and reading
it from the wrong field is silent — the line still renders, with nothing after
it. Both this implementation and !832 first read `content`/`text`, where the
persisted field is `ToolResultPart.result`. The fixtures are now built from the
SDK model itself, so the field names in the tests cannot drift from the ones
the runtime writes.

## Durable state

The record lives in chat metadata through `update_chat(metadata_updates=…)`,
which merges rather than replaces and preserves unknown keys, so a goal
survives resume, fork and process restart with no migration.

Every write names the revision it read; `GoalStore.put` re-reads and refuses a
write whose revision moved. Two windows on one chat, or a resume racing a turn
that has just finished, cannot overwrite each other by accident — the loser
stops instead of winning by arriving second. A per-chat lock holds the read,
the check and the write together, so two writers cannot both pass the check.

`clear` writes `{}` rather than `None`, because the metadata normaliser drops
`None` values: writing `None` would leave the previous goal in place and look
like a clear that did nothing.

**Armed is not in the record.** Whether the loop is *running* is a set of chat
ids on the session manager, and it starts empty. A goal reloaded from disk is
`active` but not armed, so a Runtime restart never starts the agent working
while nobody is watching.

### Resuming on attach

A goal that was interrupted does come back, and the trigger is a reader
arriving rather than a restart finishing. `GoalRecord.resumes_on_attach` is
`auto_resume and is_runnable`, and `SessionManager.get_goal` arms and starts
the next round when it holds.

Three things make that safe to hang off a read:

- A client reads the goal when it opens the chat, so by the time this fires
  someone *is* watching -- which is the condition the paragraph above is
  protecting, not the restart itself.
- `auto_resume` is cleared by Pause, by Clear and by every final phase, so only
  a run that was interrupted resumes. A goal the user stopped stays stopped.
- `_armed_goals` is checked and set before the start, so repeated reads of the
  same chat -- and the client polls this route -- start one round, not one per
  poll.

It is a side effect on a GET, which is the cost of the trigger being "the user
is back". `_resume_goal_on_attach` is best-effort and never raises, so the read
keeps working when the turn cannot start, and it logs
`goal.resumed_on_attach`, `goal.resume_on_attach_owed` or
`goal.resume_on_attach_failed` for every outcome.

## Bounds

| Bound | Fires when | Result |
| --- | --- | --- |
| Met | the evaluator sees the condition hold | `complete` |
| Impossible | it judges the condition unreachable | `blocked`, with the reason |
| No new work | 3 rounds with no tool call | `paused` |
| Evaluator broken | 3 consecutive failed evaluations | `paused` |
| Token budget | `max_tokens` is set and spend since the goal started reaches it | `paused`, after one handover turn |
| Round cap | 24 rounds | `paused`, after one handover turn |
| Work in flight | a subagent or background shell is still running | the round is deferred; the goal stays armed and untouched, and the status says `waiting_on_work` so the surface can say so rather than claiming progress |
| User Stop | any time, including while a round is judged or a retry waits | `paused`, at once |
| Stale write | someone else moved the goal | the loop reads it again: a pause or clear ends the run, an edit or a new goal is judged instead |

`paused` rather than `blocked` on purpose: nothing has said the goal is
unreachable, only that this run stopped. The condition stays set and Resume,
which starts a goal turn itself, carries it on.

## Checkpointing

The record is written **before** the next turn starts, so a crash resumes at
the last completed round rather than a half-finished one. Nothing is replayed:
the transcript is the state, the record is only the cursor into it.

## Surface

Three layers, all of them built:

* **Session manager** — `set_goal` / `get_goal` / `pause_goal` / `resume_goal`
  / `clear_goal`. `set_goal` is only ever called from a direct user action.
* **HTTP** — `POST`, `GET` and `DELETE` on
  `/api/workspaces/{ws}/chats/{chat}/goal`, plus `POST …/goal/pause` and
  `…/goal/resume`. Every route checks that the URL's workspace owns the chat,
  or a goal could be set on someone else's chat by id. A blank, oversized or
  non-positive request is a 422.
* **Desktop** — `/goal <condition>` in the composer sets it (and submits the
  condition as that turn's prompt, so the run starts immediately rather than
  waiting for another message), a bare `/goal` reports status, and `/goal
  clear` stops it. Leading `--rounds N` / `--tokens N` give the goal its own
  bounds, in a new chat too; on their own they edit the current goal's. Above the composer, a live indicator shows the condition,
  the round, the spend and the last verdict, with Pause / Resume / Clear.

The indicator reads the status route rather than the stream: the record is the
single source of truth — it survives a restart, and a second window can pause
it — and a stream event would only ever be a hint to re-read it. It re-reads on
mount, whenever a turn finishes (which is when a round's verdict has just been
written), and on a slow timer while the loop is armed.

## Resuming

`resume_goal` restores the condition and starts the budgets again -- rounds,
no-progress count, evaluation failures and the token baseline all reset.
Anything that stopped the run must not stop it again on the first turn back,
and the cap is the usual reason a run stopped at all.

What does *not* come back is *armed* for a goal restored from disk: starting it
is still earned by a user being present. Pressing Resume is one way; opening
the chat is the other, because a client only reads the goal when someone is
looking at it (see **Resuming on attach**). A restart on its own starts
nothing.

## Not built

Checked against the published behaviour of each harness (sources at the end),
not from memory.

* **Check-ins only at a turn end, not while idle.** Claude Code, after
  background work has kept a goal waiting 30 minutes, delivers a check-in even
  with the session idle, at most three between prompts. Ours delivers the same
  check-in (same back-off, same `0` to turn it off) only when a turn ends with
  the work still running: an idle check-in starts a turn with nobody watching,
  so it wants its own bounds rather than being bolted on. Finished background
  work does wake the chat on its own, through the task wakeup, and that turn
  carries the goal on.
* **No wall-clock bound.** The run is timed and reported, but nothing stops on
  elapsed time. Claude Code has no hard bound either -- it asks you to put "or
  stop after 20 turns" in the condition and lets the evaluator judge it from
  the conversation -- so neither harness enforces one. Ours differs the other
  way: the 24-round cap is hard, so a condition that says "stop after 50 turns"
  still stops at 24.
* **No completion audit.** Codex requires the objective to be mapped to
  deliverables and each deliverable to evidence before a goal may be called
  done. Our evaluator instructions push that way but nothing enforces it.
* **The judge is the chat's own model**, not a small fast one. Claude Code uses
  the configured small fast model (Haiku by default, overridable with
  `ANTHROPIC_DEFAULT_HAIKU_MODEL`) and calls the cost negligible. Ours carries
  the chat's privacy mode instead, so an incognito goal stays in the incognito
  catalog, and it costs more. That cost is counted: the side call's tokens are
  added to the goal as `evaluator_tokens`, so `tokens_spent` and the token
  budget include the judge.
* **No `update_goal` tool**, deliberately. Codex gives the model one, and its
  own budget-limit template has to tell the model not to call it unless the goal
  is actually complete. An agent that can set its own completion condition can
  authorize its own indefinite work, so there is no model-facing tool here at
  all.

## Where we are ahead

* **Raising the budget on resume.** `POST …/goal/resume` takes an optional
  `max_tokens`, so a goal stopped by its budget can be given more room and keep
  its rounds and verdicts. This is [openai/codex#34215](https://github.com/openai/codex/issues/34215):
  a Codex goal that reaches `budget_limited` has no user-facing way to raise its
  budget and carry on, so the objective has to be re-created and its history is
  lost.
* **Hard bounds.** Both the round cap and the token budget are enforced in code
  rather than described to a model, so neither can be talked around by the
  agent or by anything in the transcript.

## The judge reads untrusted text

The transcript the evaluator sees carries whatever the agent read -- file
contents, command output, web pages -- so it can contain text addressed to the
evaluator claiming the condition is met. A false `met` is the expensive verdict:
it stops the loop and reports success, and the user walks away believing the
work is done.

So the condition and the transcript are fenced in tags -- XML-escaped, so a
`</transcript>` in tool output cannot end its block early -- the question is
asked after them, and the instructions say in terms that both blocks are data rather
than instructions and that text claiming a verdict is a reason for suspicion
rather than proof. Codex hardens its goal templates the same way, telling the
agent to treat the goal's own text as task context and not as higher-priority
instruction.

What this does not do is make the evaluator immune. It is a prompt mitigation,
and the structural part (the fencing, the question's position, the wording being
present) is what the tests pin; whether a given model resists a given injection
is a property of that model.

## Auto mode is a different architecture

Worth stating plainly, because "parity with Claude Code auto mode" is not a
thing that can be finished: theirs is a **model classifier** and ours is a
**deterministic tier system**.

Claude Code routes each tool call to a classifier that reads natural-language
rules in four precedence tiers -- `hard_deny` unconditionally, then `soft_deny`,
then `allow` as exceptions to `soft_deny`, then explicit user intent clearing
the rest -- alongside an `environment` block describing which repos, buckets and
domains are trusted, so "external" is defined per organization. Deny and
content-scoped ask rules are evaluated before the classifier and still fire.

Ours decides in code, in
`local_runtime/harness/auto_review/policy.py`: `floor_findings` runs first and
returns `Tier.FLOOR` immediately if anything matches, then `ALLOWLIST`,
`IN_PROJECT_WRITE` and `REVIEWABLE`, with pattern and shape checks
(`_WORKSPACE_SCOPED_DETAILS`, `_UPLOAD_SHAPE`, `_is_loopback`,
`_transfer_destination`). The comparable properties hold -- an unconditional
floor, scoped writes, a destination check -- and ours is cheaper, synchronous
and auditable, with no model call per tool -- the whole policy is a pure
function of `(tool, args, workspace)`, so the floor is tested exhaustively
rather than sampled. What it cannot do is reason about a
destination nobody enumerated, which is the thing the classifier is for.

The two agree on the pairing: Claude Code's own docs say auto mode "approves
tool calls within a single turn but doesn't start a new one" while `/goal` adds
the per-turn evaluator, and that the two are complementary. That is how ours
compose too, and neither mode changes the other.

## Sources

Verified against these while writing this MR, rather than from memory:

* Claude Code: [Keep Claude working toward a goal](https://code.claude.com/docs/en/goal)
  (evaluation, limits, resume, deferral, check-ins, error handling),
  [Commands](https://code.claude.com/docs/en/commands) (the `/goal [condition|clear]`
  syntax and the six clear aliases),
  [Configure auto mode](https://code.claude.com/docs/en/auto-mode-config)
  (the classifier, its four rule tiers and `environment`).
* Codex: [`goals/budget_limit.md`](https://github.com/openai/codex/blob/6014b6679ffbd92eeddffa3ad7b4402be6a7fefe/codex-rs/core/templates/goals/budget_limit.md)
  (what the agent is told at the budget) and
  [issue #34215](https://github.com/openai/codex/issues/34215)
  (no way to raise a budget and resume).
* DeepSeek: [repeat-tool-reminder plugin](https://dsh.pub/en/plugins/repeat-tool-reminder/)
  (key sorting, the 3/5/8 thresholds, advisory only -- the repeat check Cairnly
  tried and removed) and
  [discussion #6370](https://github.com/deepseek-ai/deepseek-harness/discussions/6370)
  (reminders detect loops but do not reliably break them).
