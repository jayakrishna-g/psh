---
name: cairnly-report-issue
description: Reports a problem from the current conversation to the configured issue-intake endpoint (CAIRNLY_REPORT_ISSUE_URL), or saves the report locally when none is configured. Use when the user types /cairnly-report-issue, or asks to report a bug, file an issue, or report a problem with Cairnly.
---

# cairnly-report-issue

Report a problem the user just hit, using the current conversation as context. This script's only job is gathering diagnostics and sending them to the issue-intake endpoint set in `CAIRNLY_REPORT_ISSUE_URL` (with `CAIRNLY_REPORT_ISSUE_API_KEY` when it needs one); that service owns everything downstream. Without an endpoint the script saves the report as a JSON file under `~/.cairnly/issue-reports/`. Invoking the skill is itself the user's request to file — there is no separate confirmation step (see step 4).

**Produce no chat message of your own until step 5, and call `run_skill_script` (falling back to the shell command in step 3 only if it fails with the specific error described there) exactly once.** Steps 1-4 are silent: determine the report text, gather environment fields, and run the script without writing anything to the user first. The only text you output in this workflow is the single result line in step 5 (or a stop-condition message from step 0 if nothing works).

## Workflow

0. **Check prerequisites before doing anything else.** Confirm `run_skill_script` appears in your available tools. If it does not, stop immediately and tell the user plainly that issue reporting isn't available in this workspace — do not attempt a workaround. A missing tool is a stop condition, not a problem to route around.

1. **Determine the report text — a mechanical lookup, not a decision.** Evaluate the three cases below **in order** and stop at the first one that applies:
   - Case A: non-whitespace text follows `/cairnly-report-issue` in the invoking message → `report_text` = that text, verbatim (exact spelling, punctuation, line breaks).
   - Case B: Case A does not apply, **and** a qualifying user message exists anywhere earlier in this conversation → `report_text` = the single **most recent qualifying** message, verbatim. A message qualifies only if **both**: (i) it is not itself an invocation of `/cairnly-report-issue` — skip *every* such invocation you find while searching backward; and (ii) it contains actual user-typed text — skip image-only or attachment-only messages.
   - Case C: neither A nor B applies → `report_text` = `Cairnly issue report`.

2. **Read your own environment context.** Your system prompt contains several fields — collect each only if genuinely present (do not guess or substitute):
   - `Chat ID` — from the Environment section. **This is the most important field** — turn request IDs are extracted by scoping runtime logs to this chat ID. If present, it MUST be passed.
   - `reporter-email` — look for `userEmail` in the system prompt (e.g. `The user's email address is ...`)
   - `model` — from the Environment section
   - `runtime-version` — from the Environment section
   - `client-version` — from the Environment section
   - `git-branch` — from the Environment section
   - `git-commit` — from the Environment section

   OS info is always collected automatically by the script itself (`platform` module) — do not try to look it up or pass it as an arg.

3. **Determine mode and extra args:**
   - **Screenshot**: if the user explicitly provided a local file path to a screenshot (e.g. `/tmp/screenshot.png`), set `"screenshot-path"` to that path. If the user shared an image in chat but no file path is known, skip it — do not attempt to read or transcribe the image for this purpose. (A `scratch:file:...` reference to a pasted/attached image is not resolvable by this script today — same limitation as before this skill's last rewrite, not something either of these paths fixes.)

4. **Call exactly one of the two options below — never both. Choose based on what you know about this model in this session:**

   - **Option A — `run_skill_script`**: use this unless this exact model has already produced "Input should be an object" for `run_skill_script` in this session.
   - **Option B — shell fallback**: use this if Option A is already known to fail. Go directly here; do not also call `run_skill_script` after.

   Call it with:
   - `skill_name`: `"cairnly-report-issue"`
   - `script_name`: `"scripts/report_issue.py"`
   - `args`: a dict using exactly these keys (hyphens, no leading `--`) — include a key only if its value is genuinely present; omit entirely rather than passing "unknown":
     - `"report-text"` — always include; `report_text` from step 1, verbatim
     - `"chat-id"` — include if present in system prompt (required for request ID extraction); omit only if genuinely absent
     - `"reporter-email"` — from `userEmail` in system prompt; omit if not found
     - `"model"`, `"runtime-version"`, `"client-version"`, `"git-branch"`, `"git-commit"` — each omitted if not present
     - `"screenshot-path"` — only if a local file path was explicitly provided by the user

   **Known fallback:** if this call fails with a message containing `Input should be an object`, immediately fall back to this shell command instead:

   Resolve `scripts/report_issue.py` relative to the source location returned by
   `load_skill` for `cairnly-report-issue`. Use that exact path; the skill may live in
   the packaged runtime bundle, a workspace directory, or a global directory.
   Do not assume it lives under `~/.cairnly/skills` or install utilities to find it.

   Use the session's filesystem tools to write `report_text` verbatim to a UTF-8
   temporary file in an allowed writable location. This avoids shell escaping
   issues with quotes, newlines, and Markdown in the report text. Run the script
   once through the normal command tool with the Python interpreter already
   available on the runtime host:

   ```text
   python "<resolved script path>" --report-file "<temporary report file>"
   ```

   Add only the genuinely present metadata flags listed above (`--chat-id`,
   `--reporter-email`, `--model`, `--runtime-version`, `--client-version`,
   `--git-branch`, `--git-commit`, and `--screenshot-path`). Quote file paths and
   values for the session's shell. Delete the temporary report file afterward
   with the filesystem tools; a cleanup failure must not cause another intake
   submission. If the script cannot be located or Python is unavailable, report
   that setup failure and stop.

   For any other kind of failure (e.g. script ran but errored), do not fall back — report it as-is in step 5.

5. **No separate confirmation step.** The user invoking this command *is* their request to file. Do not show a draft for review, do not ask to confirm/edit/approve, and do not wait.

6. **Report the result in one line.** On success the script prints exactly one of: `Filed — <{status_url}>` (the intake service's status link, wrapped in angle brackets), `Intake recorded, status=... (no status link yet)`, or `Saved — <path> (...)` when no endpoint is configured — relay that line unchanged, and nothing else. Do not strip the angle brackets when relaying: the status link's token can end in `_`, which a bare-URL markdown autolink would silently truncate. On failure show the `ERROR: ...` line and stop; do not automatically retry.
