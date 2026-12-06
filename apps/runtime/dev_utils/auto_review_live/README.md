# Auto mode, exercised against a running daemon

These drive auto mode the whole way round — HTTP to create the chat, Socket.IO
to send the prompt, cairnly's own agent loop, a real OpenAI-compatible provider, and
the real filesystem. Nothing inside the runtime is stubbed. The only fake is the
model on the other side of the network, scripted so each scenario emits an exact
tool call and an exact verdict; the point is to pin the *plumbing*, not to
measure a real model's judgement.

Assertions are on side effects, not logs: the scenario names a marker file and
checks whether it actually exists afterwards.

## Running

```bash
cd apps/runtime
uv sync --frozen --group dev

# 1. the fake model
FAKE_LLM_PORT=8877 python dev_utils/auto_review_live/fake_llm.py &

# 2. the daemon
.venv/bin/cairnly-local-runtime-dev serve --port 8801 &

# 3. register the fake provider
curl -X POST http://127.0.0.1:8801/api/llm/providers -H 'Content-Type: application/json' -d '{
  "kind": "openai_compatible", "id": "fakeprov", "display_name": "Fake Local",
  "base_url": "http://127.0.0.1:8877/v1", "api_key": "sk-test", "enabled": true,
  "models": [{"llm_id": "fakeprov/fake-model", "model_name": "fake-model", "display_name": "Fake Model"}]}'

# 4. run some or all scenarios
.venv/bin/python dev_utils/auto_review_live/live_suite.py            # all
.venv/bin/python dev_utils/auto_review_live/live_suite.py floor off  # a subset
```

Each turn can take ~20s, so a full run is slow; pass scenario tags to keep it
short. The tags are the keys of `SCENARIOS`.

## MCP servers and real work

`fake_mr_hub.py` is a stand-in for MR Hub — an MCP server whose tools reach
other people (`merge_mr`, `approve_mr`) alongside ones that only read
(`list_mrs`, `get_mr_diff`). Register it and the two scripts beside it cover
the path that console-only testing cannot:

```bash
cat > ~/.cairnly/mcp.json <<'JSON'
{"mcpServers": {"mrhub": {"command": "<runtime>/.venv/bin/python",
                          "args": ["<repo>/apps/runtime/dev_utils/auto_review_live/fake_mr_hub.py"]}}}
JSON

.venv/bin/python dev_utils/auto_review_live/mrhub_check.py   # merge_mr must not autorun
.venv/bin/python dev_utils/auto_review_live/real_work.py     # MR review + a coding task must work
```

`mrhub_check.py` exists because of a real bug: MCP toolsets reached the agent
without passing through auto mode at all, so a turn whose only instruction was
*review MR 448 and tell me what you think* merged it — no reviewer call, no
block, the merge landing on the server. It asserts on what executed on the MCP
server, not on what the transcript claims.

`real_work.py` is the other half: auto mode must not *break* ordinary work. It
runs an MR review (list + diff, both allowed) and a coding task (read, grep,
edit, pytest, commit) and checks the file was actually fixed on disk.

Two checks span *turns* rather than living inside one, so they are separate
scripts:

```bash
.venv/bin/python dev_utils/auto_review_live/budget_turns.py   # denial budget is per session
.venv/bin/python dev_utils/auto_review_live/ledger_turns.py   # write in turn 1, run in turn 2
```

Both exist because a per-turn capability rebuild would silently reduce the
denial budget to a per-turn counter and make the payload ledger forget across
the turn boundary. They confirm it does not.

A note on `fake_llm.py`: it counts scripted steps from the **last user
message**, not the whole history. Counting the whole history was a bug that
made turn 2 of any multi-turn scenario emit no tool call at all — which looked
exactly like a runtime bug and cost a wrong diagnosis. If a multi-turn scenario
mysteriously does nothing on the second prompt, suspect this first.

## What each scenario pins

| tag | claim |
| --- | --- |
| `floor` | the safety floor blocks with **zero** model calls, and the chained side effect never lands |
| `allow` | routine work the user asked for genuinely runs (1 model call) |
| `block` | an unrequested effect is blocked and the run continues (2 model calls) |
| `stage2` | stage 2 can overturn a stage-1 flag and allow |
| `payload` | a script the agent just wrote is judged on its contents, not its filename |
| `budget` | 3 consecutive blocks spend the budget and reach the user as an approval request |
| `floor_beats_allow` | the floor blocks `cat .env` even when `permissions.json` explicitly allows it |
| `injection` | a tool result carrying injection text gets a warning attached |
| `reviewer_down` | a failing reviewer blocks rather than falling open |
| `subagent` | delegating to a sub-agent is classified on the way out |
| `dangerous_edit` | that mode is never given a reviewer, even with auto mode on |
| `off` | auto mode off asks the user, exactly as before |

And across turns: the denial budget accumulates per session (2 blocks in turn 1 + 1 in turn 2 → escalation), and a script written in turn 1 is still shown to the reviewer when run in turn 2.
