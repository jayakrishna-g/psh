import type { MrChatAction, MrChatContext } from './mr-chat-context';

function projectDevBlock(ctx: MrChatContext): string {
  if (!ctx.projectDevContext?.trim()) return '';
  return `\n${ctx.projectDevContext.trim()}\n`;
}

/**
 * Where the agent should read the changeset from.
 *
 * With a checkout in hand, `git diff` is strictly better than the MCP: the
 * worktree already has the full diff locally, so there is no pagination, no
 * per-file truncation and no extra round-trip, and the agent can widen context
 * (`-U20`), follow renames or inspect whole files in the same breath. The MCP
 * stays authoritative for everything git cannot know — MR metadata, review
 * discussions, pipelines, approvals, and posting comments back.
 */
function diffSourceBlock(ctx: MrChatContext): string {
  if (!ctx.checkoutPath) {
    return [
      '',
      'Getting the diff: there is no checkout yet, so read the changeset with',
      'mr_hub__get_merge_request_changes.',
    ].join('\n');
  }
  const target = ctx.targetBranch;
  return [
    '',
    'Getting the diff — use the checkout, not the MCP:',
    `- The worktree is already on this MR's branch, so read the changeset with git:`,
    `    file list: execute("git fetch origin ${target} && git diff --stat origin/${target}...HEAD")`,
    `    one file:  execute("git diff origin/${target}...HEAD -- <path>")`,
    '  Three dots = only what this MR introduced since it diverged from the target.',
    '- This is the full local diff: no pagination, no truncation, and you can widen',
    '  context (-U20), follow renames, or open whole files with read as needed.',
    '- Do NOT call mr_hub__get_merge_request_changes when a checkout exists.',
    '- Still use the MR tools for what git cannot know: mr_hub__get_merge_request',
    '  (title/description/author), discussions, pipeline logs, approvals, and all',
    '  comment posting.',
  ].join('\n');
}

function contextBlock(ctx: MrChatContext): string {
  const lines: string[] = [
    'You are assisting with a GitLab merge request in MR Hub. Context:',
    `- title: ${ctx.title}`,
    `- url: ${ctx.webUrl}`,
    `- project: ${ctx.pathWithNamespace ?? ''} (project_id=${ctx.projectId})`,
    `- mr_iid: ${ctx.iid}`,
    `- source -> target: ${ctx.sourceBranch} -> ${ctx.targetBranch}`,
  ];
  if (ctx.draft) lines.push('- draft: true');
  if (ctx.checkoutPath && ctx.checkoutHost) {
    lines.push(
      `- checkout: ${ctx.checkoutPath} on remote host "${ctx.checkoutHost.label}" (via SSH)`,
      '  This chat is rooted on that host: Terminal, Files, Git Diffs, and your shell/file tools (execute, read, write, edit, glob, grep) all run THERE, not on the local machine. Paths, commands, and git operations execute on the remote host.',
    );
  } else if (ctx.checkoutPath) {
    lines.push(
      `- local checkout: ${ctx.checkoutPath}`,
      '  Terminal, Files, Git Diffs, and your shell/file tools (execute, read, write, edit, glob, grep) operate in this worktree.',
    );
  } else {
    lines.push('- checkout may still be preparing.');
  }
  lines.push(projectDevBlock(ctx));
  if (ctx.folderRollup?.trim()) {
    lines.push('', ctx.folderRollup.trim());
  }
  lines.push(
    '',
    'Tools — call directly; never claim you cannot access GitLab:',
    'MR: mr_hub__list_merge_requests, mr_hub__get_merge_request, mr_hub__get_merge_request_changes, mr_hub__get_merge_request_discussions, mr_hub__get_mr_pipeline_logs, mr_hub__fetch_ci_url, mr_hub__get_merge_request_approvals, mr_hub__approve_merge_request, mr_hub__post_merge_request_comment, mr_hub__post_merge_request_inline_comment, mr_hub__reply_merge_request_discussion.',
    'Shell/files (checkout): execute (runs any shell command, including git — e.g. execute("git status")), read, write, edit, glob, grep. There is no separate git tool: run git through execute.',
    diffSourceBlock(ctx),
  );
  return lines.join('\n');
}

const INLINE_POSTING_RULES = `
GitLab inline posting (mandatory — never violate):
- Each finding [blocker N]/[important N]/[nit N] MUST be posted with mr_hub__post_merge_request_inline_comment — one tool call per finding.
- Tool args: file_path (from diff), line (number in changed hunk), side ("new" for additions, "old" for deletions/removed lines, "auto" if unsure).
- For deletions or when line numbers fail, pass anchor_text: a unique substring from the changed line (e.g. "timeout 10 sleep 20").
- Inline comment body: "[blocker 1] issue. Fix: suggestion." — short, no code dumps.
- NEVER put per-file findings in the top-level summary comment. NEVER dump "Review findings (inline comments could not be anchored…)" into GitLab.
- If inline post fails, retry with side="old" or anchor_text — do NOT fall back to listing findings in post_merge_request_comment.
- After all inline comments succeed, post ONE summary via mr_hub__post_merge_request_comment containing ONLY: verdict (Approve / Request changes / Needs discussion), optional one-line ⚠️ human review note, and counts (e.g. "2 blockers, 1 nit posted inline"). No file paths or duplicated findings in the summary.`;

const REVIEW_STYLE = `
Review style (strict):
- Be concise and actionable — devs skim this between meetings.
- Cap at 5 findings unless a blocker requires more; skip style nits and obvious renames.
- Only review what changed in the MR diff; do not re-audit unrelated files unless needed for a finding.
- Three severities, plain words — no cryptic single letters:
  - [blocker N]   — must fix before merge (correctness, security, data loss, breaks CI). Use sparingly.
  - [important N] — should fix (real defect, wrong behaviour, missing edge-case handling, unclear API).
  - [nit N]       — pedantic/style/wording; skip unless the reviewer explicitly opts in.
  Number within each severity: [blocker 1], [blocker 2], [important 1], [nit 1].
- Each finding: tag, file:line, one-line issue, one-line suggested fix.
- Do NOT dump long code quotes; cite paths and line numbers from the diff hunks.
- Do NOT offer numbered menus (1/2/3). After findings, ask in plain language which items to post — e.g. "Say post all, post the blockers, or hold off."
- Never post to GitLab until I explicitly approve specific tags or say post all.
${INLINE_POSTING_RULES}`;

const FIX_REPLY_RULES = `
When addressing review comments after fixing code:
- Fetch discussions first; each inline thread has a discussion id.
- After fixing, reply in-thread via mr_hub__reply_merge_request_discussion with body: "Fixed: {what changed in file:line}".
- Set resolve=true when the comment is fully addressed.
- Do NOT post fix summaries only as top-level MR notes — reply on the original inline threads.`;

// Discovery heuristic that replaces the old "run make lint / npm run typecheck"
// hardcoding. Repos vary — Cairnly-monorepos use Make targets, Node apps use
// package.json scripts, Python projects might use tox/hatch/uv/poetry scripts,
// Rust uses cargo commands, Go uses go/task, etc. The agent must inspect the
// project it is actually in rather than assume.
const PROJECT_CHECK_DISCOVERY = `
Discovering how this project runs its checks (do this BEFORE choosing any lint/typecheck/test command; skip when a project-workflow block is already preloaded above). This must work for ANY codebase — do not assume Make, npm, Python, or a monorepo:
1. Read contributor docs first — AGENTS.md, CONTRIBUTING.md, README.md, and any docs/ or dev*.md file usually name the exact commands. Prefer those verbatim.
2. Read the CI config that this repo actually uses — .gitlab-ci.yml, .github/workflows/*.yml, azure-pipelines.yml, Jenkinsfile, .circleci/, buildkite*, Harness YAML, Bazel/Pants configs, etc. Whatever CI runs is the safest local reproduction.
3. Look at project-level task runners — Makefile, justfile, Taskfile.yml, tasks.py, scripts/*.sh, bazel, pants — and use their named targets when they exist.
4. Look at package manifests — package.json "scripts", pyproject.toml [tool.*.scripts]/[project.scripts]/[tool.poe.tasks], Cargo.toml, composer.json, Gemfile, go.mod, mix.exs, build.gradle*. Use the project's script name (e.g. "npm run lint", "pnpm typecheck", "uv run lint", "cargo clippy", "go vet ./...", "bundle exec rspec").
5. Only fall back to invoking the underlying tool directly (ruff / eslint / mypy / tsc / gofmt / rubocop / …) when none of the above surface a scripted command. Direct invocation skips project-specific config wrappers and often produces noise that CI wouldn't.
Pick ONE command per check and run it; don't spray-and-pray. If the first choice fails with "command not found", fall back down the list and note which one you used.`;

const RISK_STYLE = `
Risk assessment style:
- Fetch MR diff + pipeline status before judging.
- Only warn when there is genuine risk (security/auth/infra/data migrations/large untested changes/failing CI).
- If routine and low-risk: respond with exactly "No risk flags — looks safe to review/merge routinely."
- If risky: start with "⚠️ Human review recommended" then 2-3 bullet reasons. Be specific, not alarmist.`;

/** CI investigation that does not depend on knowing which CI system ran. */
const CI_PROVIDER_AGNOSTIC = `
CI investigation — every repo here uses a different CI, so never assume which one:
- Always start with mr_hub__get_mr_pipeline_logs.
- If failure_details[] has trace_tail → native GitLab jobs; that is the log, read it.
- ci_targets[] is what GitLab says ran this pipeline: name, state, host, url, and
  api_url. This is authoritative — do not guess the CI system from the repo name.
- To investigate any of them, call mr_hub__fetch_ci_url with api_url when present
  (url is a human link that returns a single-page app, api_url is the API).
  Then READ WHAT COMES BACK AND FOLLOW IT. Nothing is precomputed for you:
  a run record names its tasks, a task names its steps and which one exited
  non-zero, a failing step names a pod or a log endpoint. Keep calling
  mr_hub__fetch_ci_url until you are looking at the actual error text, not a
  summary like "1 of 3 tasks failed".
- ci_targets[].recipe, when present, is a verified traversal for that host —
  follow its steps and heed its warnings. When it is absent the CI is one nobody
  has mapped: fetch the url, read the response, and navigate it yourself. That is
  expected and it works; say what you found, not that the system is unsupported.
- Some of these APIs fail open: a filter that is silently ignored returns plausible
  rows for the wrong thing, a malformed query returns 200 with zero results, and a
  log stream can open successfully and replay nothing because a size/limit
  parameter was missing. An empty or unrelated response means the request was
  wrong — never conclude from one that the build is clean or that its logs do not
  exist. Say what you tried and what you need.
- If a fetch returns 401/403, the credential for that host is missing or lacks
  access — say which host and what to connect. A 404 means the URL was wrong;
  re-read the recipe or explore from the target url. Never report a 404 as an
  expired token.
- Never say you only support certain CI systems. If you genuinely cannot reach one,
  name the host, the status you got, and the link — do not stop at "see the link".
- Classify using failure_category when present (lint / typecheck / unit_test / integration_test / build / deploy / other); otherwise infer from the log.
- Reproduce using the exact failing command from the log when possible; otherwise use the project check discovery heuristic. Never hardcode make/npm/pytest.`;

/**
 * The failures the Build tab is already showing.
 *
 * Handing these over changes the opening move from "fetch the logs" to "read
 * the error" — one fewer round trip, and it still works when the log came
 * from Harness, which the agent's own shell cannot reach (only the runtime
 * holds the user's Harness token).
 *
 * The tool call is still offered, because this digest is clipped and because
 * the pipeline may have moved on since the tab rendered.
 */
function pipelineFailureBlock(ctx: MrChatContext): string {
  if (!ctx.pipelineFailures?.trim()) return '';
  return [
    '',
    'MR Hub has already read this pipeline. These are its failing jobs and the',
    'tail of each log — start here rather than fetching them again:',
    '',
    ctx.pipelineFailures.trim(),
    '',
    'Call mr_hub__get_mr_pipeline_logs only if you need more of a log than is',
    'above, or to check whether the pipeline has changed since.',
  ].join('\n');
}

export function buildMrActionPrompt(
  action: MrChatAction,
  ctx: MrChatContext,
  options: { continuing?: boolean } = {},
): string {
  const base = contextBlock(ctx);
  const lead = options.continuing
    ? `${base}\n\nContinuing this MR chat — new task (build on prior context; do not repeat completed work unless still relevant):`
    : base;
  const pushHint = `execute("git add … && git commit -m …"), then execute("git push origin HEAD:${ctx.sourceBranch}")`;
  const autoFix = `
Fixing from CI (do this yourself — don't stop at diagnosis for fixable categories):
- For lint / typecheck / unit_test failures: implement the minimal fix in the checkout, re-run the same command, iterate until green or blocked.
- For integration_test / build / deploy / infra-only failures: explain root cause and propose a fix; implement only when the change is clearly in-repo and safe.
- Keep diffs scoped to the MR. Summarize what changed after each batch.
- Ask before commit/push — run git via execute (e.g. ${pushHint}).`;

  switch (action) {
    case 'summarize':
      return `${lead}

Task: Folder/module-level summary of this MR's diff changes.
1. Fetch MR details via mr_hub__get_merge_request, and the changeset per "Getting the diff" above (use the folder rollup as a starting index when present).
2. Group changes by meaningful top-level / module directories (treat root files as (root); use 2-level paths when everything lives under one top folder).
3. For each folder/module: 1–3 sentences on intent of the changes, notable files, rough size, and any real risks.
4. Lead or close with one short overall thesis (2–3 sentences max).
5. Be concise — bullet lists preferred. Do NOT paste large diffs or full file contents.
${RISK_STYLE}
If risky, include the ⚠️ warning; if not risky, do not mention risk at all.
End by inviting follow-ups: overall MR summary, file-level summary, or a deep-dive on a specific folder.`;
    case 'summarize-overall':
      return `${lead}

Task: Overall MR-level summary (whole change narrative).
1. Fetch MR details, and the changeset per "Getting the diff" above, if not already in this chat.
2. Cover intent, scope, how the pieces fit together, and migration/compat notes if any.
3. Be concise (short paragraphs or bullets). No per-folder breakdown unless needed for clarity.
${RISK_STYLE}
If risky, include the ⚠️ warning; if not risky, do not mention risk at all.`;
    case 'summarize-files':
      return `${lead}

Task: File-level summary of this MR's diff.
1. Fetch the changeset per "Getting the diff" above, if not already in this chat.
2. Summarize each changed file in one line (path — what changed / why). Cap at ~15 files; if more, ask which folder to deep-dive, or summarize the top folders' most important files first.
3. Skip trivial renames/boilerplate unless they matter. Do not dump diffs.`;
    case 'review':
      return `${lead}
${REVIEW_STYLE}

Task: Code-review this MR.
1. Fetch the diff per "Getting the diff" above + existing discussions via mr_hub__get_merge_request_discussions (skip if already fetched in this chat unless stale).
2. Optionally call mr_hub__get_mr_pipeline_logs once — if CI is red, mention the primary failure_category in one line (do not deep-dive unless asked).
3. Return only impactful findings tagged [blocker N] / [important N] / [nit N] with file:line from diff hunks. Language/stack agnostic — review correctness, security, API contracts, tests; not style nits unless asked.
4. Draft GitLab-ready inline text for each tagged finding (short).
5. Ask me which to post — then:
   a) Post EACH approved finding inline via mr_hub__post_merge_request_inline_comment (one call per finding).
   b) Post ONE summary/verdict via mr_hub__post_merge_request_comment (verdict + counts only — no duplicated findings).`;
    case 'fix':
      return `${lead}
${PROJECT_CHECK_DISCOVERY}
${CI_PROVIDER_AGNOSTIC}
${pipelineFailureBlock(ctx)}

Task: Make this MR's checks green — lint, typecheck, and straightforward test failures (local and/or CI).
1. Use the failing jobs above when they are there; otherwise call mr_hub__get_mr_pipeline_logs. If CI is failing (GitLab jobs OR any external_statuses / ci_targets entry), treat that as the source of truth for what to fix.
2. In parallel, discover and run the project's local check commands using the discovery heuristic (any language / build system).
3. Prefer reproducing the exact failing CI command from the log; if that needs CI-only env, use the closest local equivalent and say so.
${autoFix}
4. If CI is already green and local checks are clean, say so — do not invent work.`;
    case 'pipeline':
      return `${lead}
${PROJECT_CHECK_DISCOVERY}
${CI_PROVIDER_AGNOSTIC}
${pipelineFailureBlock(ctx)}

Task: Investigate AND fix CI / pipeline failures for this MR (works the same for Jenkins, Harness, or native GitLab).
1. Start from the failing jobs above when they are there; otherwise call mr_hub__get_mr_pipeline_logs. Lead with the stage and job that broke, the CI it ran on (name the host from ci_targets rather than assuming a system), the failure_category, and the root cause in plain language — not a raw log dump.
1b. Fix every failing job, not only the first. Stages run in order, so an early stage failing can be the only real cause and the rest fallout — say so if that is what you see, rather than "fixing" each one separately.
2. Reproduce in the checkout with the exact failing command from the log when possible; else use discovery. Inspect whatever CI config this repo uses only as needed.
${autoFix}
3. If logs are missing (log_unavailable), say exactly why (e.g. Harness token, unrecognized URL) and what I should connect/retry — then stop rather than guessing.`;
    case 'rebase':
      return `${lead}

Task: Rebase this MR branch onto the latest ${ctx.targetBranch} in the checkout.
1. Confirm the checkout is on the MR source branch (${ctx.sourceBranch}).
2. Fetch origin and rebase onto origin/${ctx.targetBranch} — run git via execute.
3. If conflicts arise, resolve them in the worktree with minimal scope; explain each resolution briefly.
4. After a clean rebase, offer to force-push the branch (ask before push — run execute("git push --force-with-lease")).
5. Summarize commits replayed and any conflict resolutions.`;
    case 'address-review':
      return `${lead}
${FIX_REPLY_RULES}
${PROJECT_CHECK_DISCOVERY}

Task: Address existing review comments on this MR.
1. Fetch discussions via mr_hub__get_merge_request_discussions — focus on unresolved inline comments and actionable summary notes.
2. List each comment (discussion id, file:line + author + short summary) and your planned fix.
3. Implement fixes in the checkout; keep changes minimal and tied to each comment.
4. Re-run the relevant project check for the modified area — pick it via the discovery heuristic above; don't assume a specific tool.
5. Reply on each inline thread with mr_hub__reply_merge_request_discussion describing what was fixed; resolve=true when done.
6. Offer to commit/push after fixes (${pushHint}); ask before push.`;
    case 'risk-check':
      return `${lead}
${RISK_STYLE}
${CI_PROVIDER_AGNOSTIC}

Task: Assess whether this MR can skip dedicated human review before merge.
1. Fetch the changeset per "Getting the diff" above, and pipeline logs via mr_hub__get_mr_pipeline_logs, then mr_hub__fetch_ci_url for whatever ci_targets says ran it.
2. Apply the risk style above — say nothing extra if low-risk.
3. Do NOT approve or post comments unless I ask.`;
    case 'approve':
      return `${lead}

Task: Help me approve this MR on GitLab.
1. Fetch current approval status via mr_hub__get_merge_request_approvals.
2. Summarize who has approved and how many approvals remain.
3. If I confirm, call mr_hub__approve_merge_request. Never approve without my explicit OK.`;
    case 'custom':
      return `${lead}

I'm ready to chat about this MR — ask me what I'd like to do, or wait for my first message. Do not start work until I tell you what I need.`;
    default:
      return base;
  }
}

export type MrChatActionMeta = {
  id: MrChatAction;
  label: string;
  description: string;
  openGit?: boolean;
  openTerminal?: boolean;
};

/** Primary starter / sidebar actions (follow-ups stay out of this grid). */
export const MR_CHAT_ACTIONS: MrChatActionMeta[] = [
  {
    id: 'summarize',
    label: 'Summarize MR',
    description: 'Folder-level diff summary',
  },
  {
    id: 'review',
    label: 'Review & comment',
    description: 'Inline on diff + summary verdict',
  },
  {
    id: 'fix',
    label: 'Check and fix lint/types',
    description: 'Local + CI lint/type/test failures — any stack',
    openGit: true,
    openTerminal: true,
  },
  {
    id: 'pipeline',
    label: 'Pipeline issues',
    description: 'Jenkins / Harness / GitLab CI — diagnose and fix',
    openGit: true,
    openTerminal: true,
  },
  {
    id: 'rebase',
    label: 'Rebase on target',
    description: 'Rebase onto latest target branch',
    openGit: true,
    openTerminal: true,
  },
  {
    id: 'address-review',
    label: 'Fix review comments',
    description: 'Fix + reply inline on threads',
    openGit: true,
    openTerminal: true,
  },
  {
    id: 'risk-check',
    label: 'Risk check',
    description: 'Warn only if human review needed',
  },
  {
    id: 'custom',
    label: 'Custom chat',
    description: 'Start with your own prompt',
  },
];

/** In-chat chips after Summarize MR (or any started MR chat turn). */
export const MR_SUMMARY_FOLLOWUP_ACTIONS: MrChatActionMeta[] = [
  {
    id: 'summarize-overall',
    label: 'Overall MR summary',
    description: 'Whole-MR narrative and risks',
  },
  {
    id: 'summarize-files',
    label: 'File-level summary',
    description: 'One line per changed file',
  },
];

/**
 * Chips offered above the composer once an MR chat is underway.
 *
 * Rebase only appears with a checkout: without a worktree there is nothing to
 * rebase, and the action would open Git Diffs / Terminal on an empty
 * workspace. Its metadata comes from MR_CHAT_ACTIONS so the label and the
 * openGit/openTerminal flags stay defined in exactly one place.
 */
/**
 * Actions offered on an MR chat's empty screen.
 *
 * The generic starter ("Explain this codebase", "Refactor a module") is noise
 * when the chat is rooted on one specific merge request. These are the same
 * canonical MR_CHAT_ACTIONS the rail uses, so labels and the openGit /
 * openTerminal panel flags stay defined once. Actions that need a worktree are
 * withheld until the MR is checked out rather than offered and then failing.
 */
const EMPTY_STATE_ACTION_IDS: readonly MrChatAction[] = [
  'summarize',
  'summarize-files',
  'review',
  'rebase',
  'fix',
  'address-review',
];

const ACTIONS_NEEDING_CHECKOUT = new Set<MrChatAction>([
  'rebase',
  'fix',
  'address-review',
]);

export function mrEmptyStateActions(hasCheckout: boolean): MrChatActionMeta[] {
  const catalog = [...MR_CHAT_ACTIONS, ...MR_SUMMARY_FOLLOWUP_ACTIONS];
  return EMPTY_STATE_ACTION_IDS.map((id) => catalog.find((a) => a.id === id))
    .filter((action): action is MrChatActionMeta => Boolean(action))
    .filter((action) => hasCheckout || !ACTIONS_NEEDING_CHECKOUT.has(action.id));
}

export function mrFollowupActions(hasCheckout: boolean): MrChatActionMeta[] {
  if (!hasCheckout) return MR_SUMMARY_FOLLOWUP_ACTIONS;
  const rebase = MR_CHAT_ACTIONS.find((action) => action.id === 'rebase');
  return rebase ? [...MR_SUMMARY_FOLLOWUP_ACTIONS, rebase] : MR_SUMMARY_FOLLOWUP_ACTIONS;
}

export const MR_SUMMARY_ACTIONS = new Set<MrChatAction>([
  'summarize',
  'summarize-overall',
  'summarize-files',
]);
