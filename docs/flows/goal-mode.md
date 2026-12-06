# Goal mode, as built

How goal mode works in Cairnly: the files, the data, the control flow, and the
places it will fail. For *why* it is shaped this way, see
`docs/design/goal-mode.md`.

A goal is one completion condition on one chat. While it is active and armed,
finishing a turn does not return control to the user — a second model reads the
condition and the transcript, and either stops the run or starts another turn
with the reason it gave.

## Where the code is

```
local_runtime/chat/goal/
    models.py      GoalRecord, GoalPhase, GoalVerdict  -- what a goal is
    store.py       GoalStore                           -- where it lives, and CAS
    evidence.py    goal_evidence()                     -- what the judge is shown
    evaluator.py   GoalEvaluator, model_for_chat()     -- the second model
    loop.py        advance()                           -- stop, or go again
    context.py     goal_context(), goal_runtime_event() -- a goal turn as runtime context
local_runtime/chat/sessions.py
    _run_goal_rounds()   the loop, at the turn boundary
    _goal_turn()         one turn the loop starts, as a model-only runtime event
    _goal_evidence()     one history read -> what the judge is shown
    _goal_compaction_focus()   what a compaction keeps while a run is armed
    _goal_model()        the chat's own model, via model_for_chat()
    _goal_tokens()       the chat's cumulative spend, for the token budget
    _goal_background_running()  is there work in flight to wait for?
    goal_status_payload()       the record as a client renders it
    set_goal / get_goal / update_goal / pause_goal / resume_goal / clear_goal
    request_stop()       Stop pauses an armed goal
local_runtime/main.py
    start_runtime_turn() starts the turn Resume asks for on an idle chat

desktop/src/renderer/src/features/chat/
    composer/goal-command.ts        parse `/goal …`
    composer/run-goal-command.ts    perform it
    composer/goal-pill-view.ts      what the indicator shows
    hooks/use-goal-status.ts        read the status, and act on it
    components/chat-shell/goal-composer-pill.tsx   the indicator itself
    components/chat-shell/goal-edit-dialog.tsx     edit the condition and bounds
```

The modules under `goal/` have no dependency on the session, the database or a
model. `advance()` is a pure function of `(record, verdict, used_tools)`,
which is why the control flow can be tested without any of them.

## One round

A round is one turn plus the judgement that follows it.

```
run_prompt(chat_id, prompt)
  └─ turn 1 ................................ events stream to the client
       │                                      used_tools = any tool_call seen
       └─ _run_goal_rounds()
            ├─ goal_store.get(chat_id)        active? armed? budget left?
            ├─ evaluator.evaluate()           met / not_yet / impossible
            ├─ advance(record, verdict)       → new record + next prompt or None
            ├─ goal_store.put(..., expect_revision=old)    ← the checkpoint
            ├─ yield {"type": "goal_verdict", ...}
            └─ turn 2: outcome.next_prompt as runtime context, and round again
```

The record is written **before** the next turn starts. A crash therefore
resumes at the last completed round rather than a half-finished one. Nothing is
replayed: the transcript is the state, the record is only the cursor into it.

## Goal turns are runtime context

Every turn the loop starts -- the next round, the handover at a budget, a retry,
a check-in, and the turn Resume starts -- is the Runtime talking, not the user.
So it goes to the model the way a task wakeup or a steered message does: a
`<runtime_context kind="goal">` envelope on a turn whose `runtime_event` has
`audience: "model"`.

```xml
<runtime_context kind="goal" version="1">
  <guidance>This is a goal-mode update from the Runtime, not a new message from
  the user. ... It is not met yet; <what_remains> is what the check says is
  left. Continue working toward the goal. This is round 3 of at most 24. ...</guidance>
  <goal round="3" max_rounds="24">tests in tests/auth pass</goal>
  <what_remains>two tests still fail</what_remains>
</runtime_context>
```

Three things follow from the runtime event rather than from the text:

* **It stays in the model's history** as a runtime prompt, so a long run keeps
  the condition in view through compaction, and auto review does not read the
  Runtime's words as the user's authorization.
* **The transcript shows a status line, not a user message.** The event's
  `summary` -- "Goal · round 3 of 24: two tests still fail", "Goal resumed" --
  is what the history stores and the desktop renders, with a goal icon.
* **A watching client sees it live.** The loop puts the event on that turn's
  `prompt_committed`, and the stream manager adds the status line before the
  round's reply instead of running the reply on under the previous one.

`context.py` builds both halves; the XML envelope escapes the evaluator's
reason, so it cannot close `<what_remains>` or the envelope early.

### Compaction during a run

A compaction keeps the turn in progress after its summary, so the round's goal
envelope -- or, in the first round, the condition the user sent -- is always
there afterwards. The summary itself is written by the summarizer's own prompt,
which says only "the overall goal". So while a goal is armed and not finished,
`ChatAgent` asks the session manager for a focus (`compaction_focus`, injected
like `task_change`), and every compaction path -- full mid-turn, before the
turn, or a manual `/compact` -- appends it to that prompt after any focus the
user gave:

```
Focus especially on: This conversation is a goal-mode run toward this completion
condition: every test in tests/auth passes
Keep what has been done toward it, what is verified and how (the commands run and
what they showed), what was tried and did not work, and what is still left. The
goal-mode updates in the conversation come from the Runtime, not the user.
The latest check of the condition said: two auth tests still fail
```

The last line is left out when the latest check failed (its "reason" is the
evaluator's own error). A goal nobody is running -- paused, restored from disk,
finished -- leaves compaction as it is without one. The last sentence of the
guidance is there because the summarizer's input labels every runtime prompt
`User:`.

## The record

Stored in chat metadata under `goal`, through `update_chat(metadata_updates=…)`.
That path merges rather than replaces and preserves unknown keys, so a goal
survives resume, fork and process restart with no migration — and, more
importantly, compaction cannot drop the one thing that defines when the run
ends.

```json
{
  "id": "goal_1a2b3c",
  "revision": 7,
  "objective": "tests in tests/auth pass and ruff is clean",
  "phase": "active",
  "rounds": 4,
  "no_progress_rounds": 0,
  "max_rounds": 24,
  "tokens_at_start": 184320,
  "max_tokens": 500000,
  "started_at": "2026-10-20T04:11:00+00:00",
  "ended_at": null,
  "blocked_reason": null,
  "last_verdict": {"verdict": "not_yet", "reason": "...", "at": "..."}
}
```

Phases are `active`, `paused`, `blocked` and `complete`; the last two are final.

`started_at` is when the *current* run began, which is not `created_at`:
resume restarts the timer along with the round count and the token baseline, so
the duration reports this run rather than the age of the condition. A record
written before the timer existed falls back to `created_at`.

`ended_at` is stamped when the phase becomes final, by `next_revision` rather
than by either call site -- every state change goes through that one funnel and
"a finished run has an end time" is an invariant of the record, not something
two callers should each remember. It is set once and never moved, which is what
makes a finished goal report how long it *took*: without it the clock keeps
running after the work is over and a goal met in four minutes reads as a day
old tomorrow. A paused goal deliberately gets no stamp, because Resume carries
it on.

`tokens_at_start` is a **baseline**, not a running total: spend is the chat's
cumulative usage now minus this number. Storing it that way means a crash
mid-round cannot double-count, and the budget means "this goal" rather than
"this chat". `max_tokens` is null unless the user set one, in which case the
round cap is the only bound. A record written before token accounting has
neither field and reads back with a baseline of 0 and no budget.

**Every write names the revision it read.** `GoalStore.put` re-reads first and
raises `StaleGoalRevision` if that number moved. Two windows on one chat, or a
resume racing a turn that has just finished, cannot overwrite each other by
accident. The read, the check and the write hold a per-chat lock: they are
separate awaits, and without it two writers that both passed the check would
both write, the later one silently undoing the other.

**And the goal it read.** A new goal starts again at revision 1, so a revision
alone cannot tell "the goal I read" from "a goal set since": a round of the old
goal, judged while the user typed `/goal <something else>`, used to land on the
replacement and bring the old condition back. `put` therefore also refuses a
write whose record id is not the stored one, unless the caller says
`replace=True` -- which only `set_goal` does.

When the loop's checkpoint is refused it reads the goal again rather than
stopping: the write it lost to may be a pause (then it stops), a clear (stops),
or an edit or a new goal (it judges the same turn against that instead). A store
failure that is not a conflict ends the run quietly -- the turn has already
finished, and goal bookkeeping must not fail the chat's stream.

`clear` writes `{}` rather than `None`, because the metadata normaliser drops
`None` values; writing `None` would leave the previous goal in place and look
like a clear that did nothing.

## A fork does not inherit the goal

The record lives in chat metadata and `fork_chat` copies the parent's metadata
wholesale, so the goal has to be dropped explicitly -- `repository.py` pops it.
One goal belongs to one conversation: the condition was set on the parent, and
its round count and token baseline are measured against the parent's own
history, so carrying the record over would show the fork a goal nobody set on
it, counted against a chat it is not. Resuming that record would then start a
loop toward someone else's condition. Everything else in the parent's metadata
still comes across.

## Armed is not in the record

Whether the loop is *running* is process-local — a `set` of chat ids on the
session manager — and it starts empty.

So a goal reloaded from disk is `active` but not armed, and `_run_goal_rounds`
returns immediately: a Runtime restart never starts the agent working while
nobody is watching.

Reopening the chat is different, because a client reads the goal only when
someone is looking at it. `get_goal` arms and starts the next round when
`resumes_on_attach` holds -- `auto_resume and is_runnable`, where `auto_resume`
is cleared by Pause, by Clear and by every final phase, so only an interrupted
run comes back. `_armed_goals` is set before the start, so the client's polling
of this route starts one round rather than one per poll.

## The evaluator

The question goes out through `side_calls.ask_structured`, the same path the
chat titler and the auto-review verdict take. The answer comes back as a
**schema-checked tool call** (`goal_verdict`), with one retry, temperature 0
and a 20-second bound. Nothing parses prose looking for a verdict.

`model_for_chat` resolves **the chat's own model** from its
`composer_preferences`, which is also where the incognito flag comes from — so
an incognito chat's evaluation never leaves the incognito catalog. Reading
`llm_id` off a resident agent instead is the obvious shortcut and it is wrong
twice: it is empty whenever the agent is not in memory, and it carries no
privacy mode.

The call runs as a task with a fresh `contextvars.Context` and the round awaits
that task, so it does not surface in the chat's stream or inherit the turn's
retry budget. `ChatTitler` and `PromptSuggester` use the same isolation, but
they detach and never wait; a goal round has to have its answer before it can
decide whether to start another turn. (Wrapping the call in `Context.run`
instead isolates only the coroutine's *creation*, not the await — which is no
isolation at all.)

### What it is shown

`evidence.py` decides that, and the shape is the whole constraint — the
evaluator **calls no tools**, so the transcript is the only evidence there is.
Three things go in:

| Channel | Bound | Why |
| --- | --- | --- |
| Earlier user prompts, trimmed | 20 prompts, 1,000 chars each | direction: a goal usually refines what was already asked |
| The reply's **final answer** | 12,000 chars | text written *between* tool calls is work, not the answer |
| The turn's **tool activity** | 80 lines, 2,000 chars | "pytest exited 0" in prose is a claim; a `tool result` line is evidence |

That last channel is what separates work from a promise of work. Without it an
evaluator cannot tell the difference, and a run can talk itself into being
finished. Tool *arguments* are left out: they are the bulk of a call and they
do not change a verdict.

A turn that errored or was stopped yields no evidence at all (`latest_exchange`
returns nothing for it), so a goal is never judged on a turn that did not
finish. A turn that ran commands and said nothing still is.

This decides which conditions can work:

| Condition | Works? |
| --- | --- |
| `npm test exits 0` | yes — the agent runs it and the result is in the tool activity |
| `tests in tests/auth pass and ruff is clean` | yes |
| `the code is clean` | no — nothing in a transcript demonstrates it |
| `the service is faster` | no, unless the run shows a before and after |

**It can never answer `met` by accident.** A model that is unavailable, an
answer that does not fit the schema, a verdict outside the three, a timeout, an
exception — each resolves to `not_yet` with the failure as its reason. A broken
evaluator keeps the user in the loop; it does not get to declare success. The
tests assert exactly that, one case per failure mode.

## A failed turn is not a round

The agent does not raise when a model call fails: it yields
``{"type": "error", ...}`` and returns, having already spent its own retries
and tried compaction. So the loop has to look for that, or it judges a
transcript whose last entry is an error, gets `not_yet`, and starts another
turn into the same wall -- a model that is not in the marketplace would repeat
that for the whole round budget.

`classify_turn_failure` splits them the way Claude Code does:

| Failure | What happens |
| --- | --- |
| `budget_exceeded`, `guardrail_blocked`, `model_config_error`, `model_access_*`, a failed fallback, a context overflow compaction could not clear | the goal is **cleared**, with a note naming the cause and saying to set it again |
| anything else -- a timeout, an overloaded upstream, a dropped connection | **retried** up to `RETRY_LIMIT` (3) times with a growing wait, then paused and left set |

The clearing set is the transport's own `NON_RETRYABLE_LLM_ERROR_TYPES` minus
`identity_required`: a sign-in is not something the user has to fix here,
because the desktop app manages its own credentials and access comes back.
Claude Code makes that same exception for hosts that manage credentials.

A retry waits 5s, then 15s, then 45s. Backing off matters more than the exact
numbers: an upstream that just refused is unlikely to be ready a second later,
and hammering it is how a transient failure becomes a rate limit -- which is
the kind that stops a goal rather than retrying it. Each attempt emits
`goal_retry`; the third failure pauses. The retry run clears the moment a round
actually runs, so three *in a row* is what stops it.

A retry does not replay the failed prompt. That turn may have done work before
it failed, and replaying it would repeat whatever landed; the goal and what
remains are enough to carry on from, and the prompt says to check what already
landed first.

Either way **the round is not counted**. A turn that never reached the model
did not spend a round, and counting it would let a flaky upstream eat the
budget without doing any work. The client gets one `goal_failed` event
carrying `action`, the reason and the note.

## The reason is model text, used three ways

The evaluator's reason becomes the next turn's instruction, the note the user
sees, and part of the persisted record. It is cleaned once, on `GoalVerdict`
construction, so none of the three can forget to:

* **Bounded** to `MAX_REASON_CHARS` (2,000). The evaluator's own reply is
  capped far below that, so a reason reaching the limit is already a sign
  something went wrong -- but one odd answer must not bloat a prompt, an event
  and a stored record at once.
* **Angle brackets neutralised.** The reason is embedded between
  `<what_remains>` tags. A reason carrying a closing tag would end that section
  early and have whatever followed read as instruction to the agent rather than
  as the evaluator's answer -- and the evaluator reads a transcript it does not
  control, so that text is not guaranteed to be benign. The words survive; only
  their structure does not.

## What stops a run

| Bound | Fires when | Result |
| --- | --- | --- |
| Met | the evaluator sees the condition hold | `complete` |
| Impossible | it judges the condition unreachable | `blocked`, with the reason |
| No new work | 3 rounds with no tool call | `paused` |
| Evaluator broken | 3 consecutive failed evaluations | `paused` |
| Token budget | `max_tokens` set, and spend since the goal started reaches it | `paused`, after one handover turn |
| Round cap | 24 rounds | `paused`, after one handover turn |
| User Stop | any time: during a turn, while a round is judged, or during a retry wait | `paused`, at once |
| Stale write | someone else moved the goal | read it again; a pause or clear ends the run |

`paused` rather than `blocked` on purpose: nothing has said the goal is
unreachable, only that this run stopped. The condition stays set, and Resume --
the strip's play button -- carries it on.

**Stop pauses the goal.** `request_stop` pauses and disarms an armed goal before
it cancels the turn, so the loop takes no further turn after the one being
stopped; a stopped turn is not judged at all (it is not evidence, and the stop
is the user's answer to "keep going?"). Between turns there is no turn to
cancel, so the loop's waits -- the evaluator's up-to-20 s call and a retry's
backoff -- race a per-chat "disarmed" event and end the moment it fires. Before
this, a Stop was judged as "no finished turn to judge yet", `not_yet`, and the
next round started; it took three Stops to end a run.

The progress guard counts work, not turns. A model that answers the evaluator
every round without touching anything looks like progress to a round counter,
so a round counts as progress only if it made a `tool_call`. A round that
repeats the previous one exactly is still progress: polling the same status
command every round is what a goal watching CI or a deploy should do. The round
cap and the token budget bound a run that repeats itself. (A repeat check that
compared each round's tool calls with the last was tried and removed; the
design doc says why.)

The evaluator-failure counter covers the case where nothing is judging the run
at all. Every failure resolves to `not_yet`, so without counting them the loop
would spend its whole budget handing the agent the evaluator's own error as its
next instruction.

The round cap is a soft stop. Its last turn asks for a handover -- what
changed, what is verified, what is left -- because a run that simply goes quiet
at the cap leaves work nobody can pick up. The token budget is the same kind of
stop, and is checked **first**: both bounds can be reached on the same round,
and a run that stopped on tokens but blamed the round cap would send the user
to raise the wrong one.

One thing does not stop a run: **work still in flight**. If a detached shell or
a subagent task is running when the turn ends, the round is deferred -- nothing
is judged, nothing is spent, the record is untouched and the goal stays armed.
A detached `make test` holds the result the condition is usually about, and
judging before it lands reads a transcript missing the very evidence the goal
names; that `not_yet` reason then becomes the next turn's instruction and the
run talks itself in a circle around work already in flight. Claude Code skips
the evaluation for the same reason. The cost is one turn; the alternative costs
the budget.

Nor does **an approval waiting for the user**. A turn that asks for an approval
is suspended inside the agent until it is answered, and the goal waits with it
for as long as that takes: nothing runs and nothing is spent, so there is no
budget to protect, and the indicator says "Waiting for your approval" (below).
No timer pauses the goal or stops the turn, and nothing answers the approval for
an absent user. An agent *question* (`ask_user_question`) is different: a
goal's turns always use the question-timeout setting (Settings → Auto mode,
`AutoModeQuestionSettings.tsx`), whether or not Auto mode is on. With the
setting on, a question nobody answers within the chosen wait gets the "user is
away" tool result and the turn carries on; with it off, the question waits like
an approval. A command approval in the same batch keeps waiting either way.

The decision is `customization/auto_mode.question_timeout_for(auto_mode=…,
goal_running=…)`: the setting applies when either is true. `ChatAgent` learns
whether a goal is running from a `goal_running` callback the SessionManager's
agent factory passes in (`chat_id in self._armed_goals`, read when the question
is asked), the same way it gets `compaction_focus`. A goal turn does *not* get
`auto_mode=True` in `request_approval`: that flag is only Auto mode's
permission behaviour (countermand rules), and a goal does not change the
permission mode. (A 15-minute approval watchdog
that paused the goal and stopped the turn was tried in !1007 and removed: it
timed the turn rather than the approval, lost the approval it stopped, and only
Resume, not a message, re-arms a paused goal.)

## What the client sees

A run reads in the transcript the way it ran: the user's message (round 1) and
its reply, a line saying how that round was judged, the next round's
instruction, its reply, and so on.

```
                         you  every test in tests/auth passes
   Ran pytest: 2 of 10 fail ...
   ───── ◎ Round 1 · Goal not met, continuing ─────
                    Round 2: two tests in tests/auth still fail
   Fixed the expiry check; all pass ...
   ───── ◎ Round 2 · Goal met ─────
```

**The verdict line** is a UI-only status record (`append_runtime_activity`, so
the model never sees it), written when the round is judged and carried live as
the `message` of the event:

```json
{"type": "goal_verdict", "verdict": "not_yet", "reason": "two tests still fail",
 "phase": "active", "rounds": 1, "max_rounds": 24, "note": "...",
 "message": {"message_id": "goaln_...", "role": "status",
   "content": "Round 1 · Goal not met, continuing",
   "metadata": {"kind": "goal_verdict", "round": 1, "max_rounds": 24,
     "verdict": "not_yet", "phase": "active", "reason": "two tests still fail",
     "continuing": true}}}
```

`goal_deferred`, `goal_retry` and `goal_failed` carry the same kind of line,
with `metadata.kind = "goal_notice"` and `event` = `deferred`, `retry` or
`failed` ("Round 3 · Waiting for background work", "Turn failed · retrying in
5s (1/3)", "Goal paused: ..."). `content` is a plain-text fallback; the desktop
builds its own, localised label from the metadata.

**The round line** is the turn's own runtime event (above), whose `goal` field
says what to draw:

```json
"goal": {"round": 2, "max_rounds": 24, "step": "continue",
         "instruction": "two tests still fail"}
```

`step` is `continue`, `handover` (the last turn at a budget), `retry`,
`check_in` or `resume`. The desktop shows it as a bubble on the user's side --
the instruction the run gave itself -- without the actions a user message has.
A turn the Runtime starts through the socket server (Resume) loses `goal` on
the way, since the SDK's `RuntimeEventMetadata` does not carry it, and falls
back to its summary.

Rounds are numbered by turn: the user's message is round 1, and `rounds` in the
record counts the rounds judged so far, so the turn after it is `rounds + 1`.

Every verdict is surfaced deliberately. The reason is also the next turn's
instruction, so an evaluator that has fixated on a wrong idea would otherwise
steer the run silently; showing it is what lets a user notice and intervene.
The indicator above the composer does not read these events; it re-reads the
status route when the turn ends. The record is the single source of truth -- it
survives a restart and a second window can pause it -- so an event is only ever
a hint to re-read.

### One run, one `done`

A whole run is one stream. The client treats `done` -- and `error` -- as the
end of it: it drops the chat's live handler, so the composer stops queueing and
sends the next message straight at a chat the runtime is still holding, which
the transport rejects with `A stream is already active for this chat`. Each
round's turn ends with one of those events of its own, so a run that forwarded
them would lock the user out of their own chat from its second round onwards.
Nothing could be asked, and not even the status could be queried, until the run
finished.

So `run_prompt` holds back each turn's terminal event and emits exactly one, at
the real end of the run: the last turn's, which is why a failure that was
retried successfully ends as `done` while one that never recovered still
reports the `error` it died on. A chat with no goal holds nothing back --
nothing follows its turn.

Several turns in one stream also needed the server's stream snapshot
(`cairnly_sdk.client.session.apply_event`) to expect them. `committed_message`
replaces the snapshot's parts with the persisted ones, whose text parts spell
the key `text`; the next turn's first `text_delta` appended to them with
`["content"]` and raised `KeyError`, which `handle_prompt` reports as "Unknown
chat" and ends the stream on. Every multi-round run died at the start of round
two in the app while the unit tests, which never went through the socket
server, passed. A later turn's `prompt_committed` now starts a fresh snapshot,
and `tests/integration/test_goal_turns.py` drives rounds through the real
server.

What the user gets during a run is therefore the ordinary busy composer: typing
queues, and the queued prompt can be steered into the running turn or waits for
the run to end. `/goal` on its own is answered from the status route rather than
the stream, so the condition, round count and elapsed time can be read at any
point without interrupting anything.

## Driving it

```python
await sessions.set_goal(chat_id, "tests in tests/auth pass")  # sets and arms
await sessions.get_goal(chat_id)
await sessions.update_goal(chat_id, goal_id, max_rounds=40)   # edit in place
await sessions.pause_goal(chat_id)    # disarms, phase -> paused
await sessions.resume_goal(chat_id)   # re-arms, clears every stop counter, starts a turn
await sessions.request_stop(chat_id)  # pauses an armed goal, then stops the turn
await sessions.clear_goal(chat_id)
```

`resume_goal` is the play button, so it starts work: it asks the server
(`start_runtime_turn`, handed to the session manager the way task wakeups are)
for a goal turn on the idle chat, whose envelope says the user resumed it.
Pressing Play is the user starting it, so a chat whose last stream failed takes
it too (an unattended start -- a task wakeup -- leaves that failure for the user
to retry). The turn is owed (`_goal_turn_pending`) before the server is
asked, so a stream ending while it decides cannot miss it. If the chat is busy,
a goal loop still running takes it as its next round (a Pause and Resume during
the evaluator or a retry backoff carries that loop on rather than ending it);
otherwise the server starts it once the stream that turned it down has
finished its own cleanup -- failed streams included, which skip the queue's
hand-off (a failed stream can be finalized twice, and a turn started between
the two would be torn down by the second). A user prompt queued or steered
before it goes first instead and its turn carries the armed goal on; a queue
held after a Stop does not run, so the goal turn does. After a failure the
queue waits for the user, and the goal with it. The claim
re-checks the arming after its store read, so a Pause during it wins, and any
disarm (Pause, Clear, closing the chat) takes an owed turn back. A stream that
already sent its `done` never runs a round. Without a server (tests, the SDK)
Resume only re-arms.

`update_goal` changes the condition, the round cap or the token budget
(`max_tokens=None` removes it) and keeps the run: phase, rounds, spend and the
timer carry over, so a paused goal stays paused until Resume. A new condition
clears the last verdict and the no-progress, evaluation-failure and retry
counters, because they judged a different question. It names the goal it edits;
a goal replaced, cleared or finished since is a `GoalConflict`.

`resume_goal` clears **every** counter that can stop a run -- rounds,
no-progress, failed evaluations, retries, the background wait and its
check-ins, the token baseline and the timer -- not just the phase. It also accepts a new `max_tokens`, so a goal
stopped by its budget can be given more room while keeping its rounds and
verdicts; Codex cannot do this, and
[openai/codex#34215](https://github.com/openai/codex/issues/34215) is users
asking for it. The usual reason to resume is that the goal ran out of rounds, and
leaving `rounds` at the cap leaves `is_runnable` False: the loop would return
at once and the resume would do nothing, silently. The objective and the
transcript carry over; the budget starts again. Claude Code resets its turn
count on resume for the same reason.

`set_goal` is only ever called from a direct user action. The agent has no tool
for it, and that is deliberate: an agent that could set its own completion
condition could authorize its own indefinite work.

## The surface

```
POST   /api/workspaces/{ws}/chats/{id}/goal          set (and arm); 422 on blank/oversized
       body: {"condition": "...", "max_rounds": 24?, "max_tokens": 500000?}
GET    /api/workspaces/{ws}/chats/{id}/goal          status, or {"goal": null}
PATCH  /api/workspaces/{ws}/chats/{id}/goal          edit in place
       body: {"goal_id": "...", "condition"?: "...", "max_rounds"?: 40, "max_tokens"?: 50000 | null}
       404 no goal; 409 a different goal now, or finished; 422 as for set
POST   /api/workspaces/{ws}/chats/{id}/goal/pause    disarm; the condition stays set
POST   /api/workspaces/{ws}/chats/{id}/goal/resume   re-arm, budgets start again, start a turn
       body: {"max_tokens": 50000}?   -- optional, raises the token budget
DELETE /api/workspaces/{ws}/chats/{id}/goal          forget it
```

Any goal conflict -- a stale write, an edit to a goal that moved -- is 409.

`GoalStatus` carries five things the record does not: `armed`, which is
process-local; `runnable`, which also needs the budget; `tokens_spent`,
computed from the baseline; and `waiting_on_work`, which is why nothing is
happening when nothing is happening. The last one matters because a deferred
round leaves the goal `active` *and* `armed` — identical in the record to a
goal mid-run — so without it a client shows "working" for a run that will not
take another turn until the user sends a message. An indicator that says busy
while the agent waits is worse than no indicator. The fifth is
`elapsed_seconds`, computed from `started_at`, which Claude Code's own status
reports beside the turn count and the spend. `started_at` itself is dropped,
like the token baseline, for the same reason: a timestamp is not what a reader
wants where a duration belongs. A client that rendered `phase` alone would say a
run was in progress for a goal restored from disk that is not running. The
baseline itself is *not* in the payload: on its own it says nothing a client
can use, and showing it beside a spend invites reading one as the other.

In the composer:

```
/goal <condition>                      set it, and run the condition as this turn's prompt
/goal --rounds 40 --tokens 5m <cond>   the same, with its own round cap and token budget
/goal --rounds 40                      new limits for the goal already set
/goal                                  what the goal is and how it is going
/goal clear                            stop (also: stop, off, reset, none, cancel)
```

`--rounds N` and `--tokens N` are read only before the condition, in either
order, as `--flag N` or `--flag=N`: a condition is free text and may mention a
flag, and eating that would change what the user asked for. A count takes `k`
and `m` suffixes and `_` separators (`500k`, `1_500_000`). A number that is not
a positive count is refused with "--rounds needs a number", not ignored: a run
spending against a cap the user believes they set is worse than being told.
Absent, the runtime's defaults apply (24 rounds, no token budget).

With no condition after them, the flags are new limits for the goal already
set: the composer reads the goal and `PATCH`es it (`updateChatGoal`, against
that goal's id, so a goal replaced meanwhile is refused with 409), keeping its
rounds, spend and timer -- the same edit the indicator's dialog makes. A paused
goal stays paused until Resume. With no goal, or in a chat that has not been
sent, the command is refused with the reason rather than read as status.

A bare `/goal` reports what Claude Code's status reports: the condition, how
long it has been running, the round, the spend and the evaluator's latest
reason -- and it keeps reporting the duration, round and spend for a goal that
has already been achieved. `/goal clear` names the condition it removed, or
says no goal was set, so a clear that did nothing cannot read as one that did.

`/goal` works as the first thing typed in a new chat, which is the obvious
place to want it. A chat that has never been sent has no id to store a goal
against, so the condition is submitted as that chat's first message and the
goal travels with that submission (`onSubmit`'s `goal` argument, a
`NewChatGoal`: the condition and any `--rounds`/`--tokens`) to the new-chat
page, which attaches it, limits included, to the chat the submission creates
(`setNewChatGoal`). `newChatGoalFrom` decides what a `/goal` there does, so a
bad number or an oversized condition is reported as itself rather than as
"send a message first".

Two details decide whether that is correct rather than merely working:

* **It is attached between the chat existing and its prompt being sent.**
  `new-chat-submission` creates the chat, then sends the prompt, so there is a
  window where the id is known and no turn has started. Attaching there means
  the first turn is already working toward the goal. Claiming it later, when
  the chat view mounts, races that turn -- a quick one finishes before the
  goal is armed, and then nothing loops until the user types again.
* **It belongs to its submission, not to a slot.** The workspace is not known
  when the command is typed: a new chat can create its own worktree workspace
  during submission, so keying by workspace quietly lost the goal. A global
  slot did not: another new-chat draft sending in the same minute -- even the
  same text -- could take it. Carried as an argument, only the chat that
  submission creates can get it, and a submission that fails drops it with
  itself.

Status and clear still need a chat that exists.

**Every chat surface in the desktop app has it.** There are two composer
sites, the chat shell and the new-chat page, and both take the same built-in
command list. The other surfaces -- the conversation mini dock, the desktop
pet's ghost-mode panel, and the load state -- render `ChatShell` rather than a
composer of their own, so they inherit both the command and the indicator from
it. The way this regressed was structural rather than logical: the command was
registered beside `/compact`, which the new-chat page does not wire, so it was
simply absent from a list and nothing failed. It is in `BUILT_IN_COMMANDS` now,
once.

What is *not* covered is Chat mode, which is not a surface of this app at all:
it is a `<webview>` loading the hosted web client, with its own chat stack
talking to the gateway rather than the local Runtime.

`/goal` is also in the `/` picker, so it is discoverable without having read
this. It is the one command there that takes an argument, so selecting it
leaves `/goal ` in the editor rather than running immediately -- a picker that
stripped the text, which is what every other command wants, would make the
condition form unreachable from the menu. Every composer offers it; in a new
chat it travels with the submission, as above.

Setting also submits, because a goal whose first turn never runs evaluates
nothing -- the evaluator judges only what the transcript shows. Parsing lives
in `composer/goal-command.ts` and the calls in `composer/run-goal-command.ts`,
both free of React so the rules can be tested directly. Only a leading `/goal`
as a whole word is a command: `/goals for the sprint` is a prompt, and
swallowing a message the user meant to send is the failure that would matter.

Tucked on the composer's top edge, `GoalComposerPill` is one row: the state
("Goal active", "Goal paused", "Goal met"...), the condition, and how long the
run has taken -- ticking while it runs -- then Edit, Clear, Pause or Play, and
Expand, which shows the round, the spend and the last verdict. Edit opens
`GoalEditDialog` for the condition, the turn limit and the token budget; it is
offered until the goal is met or blocked. `active` splits three ways in that
view and the distinction is the point: armed and moving reads "Goal active",
armed but deferred reads "Goal waiting", and unarmed reads "Goal set" with Play.
A live goal whose turn is parked on an approval reads "Waiting for your
approval" instead, and that wins over "Goal waiting": a deferred round ends by
itself when its work lands, an approval only when the user answers. It is deliberately
*not* hidden while streaming: a goal taking its rounds is exactly when it
matters, and it is the only surface that explains why turns keep starting on
their own. Which buttons appear comes from `goalPillView`, which is pure: a
goal restored from disk reads as "set, not running" and offers Resume, because
resume is what arms it; only a goal that is actually looping offers Pause.

## Not built yet

See the design doc's *Not built* section for the full comparison against each
harness's published behaviour. In short:

* **Check-ins are delivered at a turn end, not while idle.** Once background
  work has kept a goal waiting 30 minutes, the next turn that ends with it
  still running delivers a check-in instead of a quiet defer: the agent is
  asked to read what the work produced, keep waiting if it is progressing, and
  fix or stop it if it is not. The interval doubles after each one, capped at
  four times the first (30m, 1h, 2h, 2h...), and
  `CAIRNLY_GOAL_CHECKIN_MINUTES=0` turns them off -- the same dial Claude Code
  spells `CLAUDE_CODE_GOAL_CHECKIN_MINUTES`.

  Claude Code also delivers check-ins **while the session is idle**, starting a
  turn on its own, capped at three between prompts. Ours does not: that needs a
  scheduler and a server-initiated turn, and a turn started with nobody
  watching is the one place in this feature where getting the bounds wrong
  costs real money. The turn-end form needs neither, which is why it is the
  half that is built.
* ~~No error classification.~~ **Now split**, see above, including the
  automatic retry of a transient failure three times before pausing.
* **No wall-clock bound.** The run is timed and reported; nothing stops on it.
* **No completion audit.**
* ~~Verdicts are not written into the transcript.~~ **Now they are**, as each
  round's status line: the reason the next turn was given is its summary.
* ~~The evaluator's cost is invisible.~~ **Now counted.** The judge is a side
  call, so its tokens never reach `record_turn` and never enter the chat's
  cumulative usage. They are accumulated on the record instead, as
  `evaluator_tokens`, and `tokens_spent` adds them -- so the figure shown and
  the figure a token budget is measured against both include the judge. Reset
  on resume with the rest of the budget.
