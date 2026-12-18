// Type shapes mirroring the runtime scheduler models (local_runtime scheduler,
// see the "psh Scheduler" TDD). Tasks are scoped to a workspace on this
// machine; every run executes as a new chat in that workspace.

/** `manual` has no trigger — the task runs only when explicitly triggered. */
export type ScheduleType = 'interval' | 'cron' | 'one_time' | 'manual';
/** `failed` means auto-paused after repeated consecutive failures. */
export type TaskStatus = 'active' | 'paused' | 'completed' | 'failed';
/** Legacy wire field. `notify` once sent a chat message; nothing reads it
 *  now, so new and edited tasks send `silent` and `notify_desktop` alone says
 *  whether a finished run raises a notification. */
export type DeliveryMode = 'notify' | 'silent';

/**
 * What a run may do on its own. This matters more for a scheduled task than
 * an interactive chat: `edit` asks before writing files or running commands,
 * and with nobody watching, the run simply waits.
 */
export type PermissionMode = 'edit' | 'plan' | 'dangerous-edit';

/**
 * What the form offers, in the composer's own vocabulary.
 *
 * The composer asks one question — who approves an action the agent wants to
 * take? — and a scheduled task asks the same one, so it uses the same four
 * answers rather than inventing a parallel set. `auto` is not a fourth
 * harness mode: on the wire it is `edit` plus `auto_mode`, exactly the pair
 * the composer sends.
 */
export type TaskPosture = 'auto' | 'plan' | 'edit' | 'dangerous-edit';

/** New tasks start on Auto: it is the one posture that can do the work and
 *  still reach an end while nobody is at the machine. */
export const DEFAULT_TASK_POSTURE: TaskPosture = 'auto';

/** New tasks report back with a desktop notification. These and the posture
 *  above are the only defaults a new task gets, whether it starts blank or
 *  from a template -- both go through the same form. */
export const DEFAULT_TASK_DELIVERY: DeliveryMode = 'silent';
export const DEFAULT_NOTIFY_DESKTOP = true;

export const TASK_POSTURES: Array<{
  value: TaskPosture;
  label: string;
  hint: string;
}> = [
  {
    value: 'auto',
    label: 'Auto',
    hint: 'A review model approves each action. The only setting that both acts and finishes with nobody watching — which is why new tasks start here.',
  },
  {
    value: 'plan',
    label: 'Plan',
    hint: 'Reads and analyses, never edits files or runs commands.',
  },
  {
    value: 'edit',
    label: 'Ask me',
    hint: 'Pauses for each edit or command. Unattended, the run waits an hour for you and then declines.',
  },
  {
    value: 'dangerous-edit',
    label: 'Bypass',
    hint: 'Edits files and runs commands without asking. Only for work you would approve every time.',
  },
];

/** The posture a stored task is in. Auto wins when set, because that is the
 *  pair the runtime pins onto the run. */
export function postureOf(task: {
  permission_mode?: PermissionMode | null;
  auto_mode?: boolean | null;
}): TaskPosture {
  if (task.auto_mode) return 'auto';
  return task.permission_mode ?? DEFAULT_TASK_POSTURE;
}

/** The two fields a posture writes. */
export function postureFields(posture: TaskPosture): {
  permission_mode: PermissionMode;
  auto_mode: boolean;
} {
  return posture === 'auto'
    ? { permission_mode: 'edit', auto_mode: true }
    : { permission_mode: posture, auto_mode: false };
}

/** The short label a list row shows for a task's posture. */
export function modeLabel(task: {
  permission_mode?: PermissionMode | null;
  auto_mode?: boolean | null;
}): string {
  const posture = postureOf(task);
  return TASK_POSTURES.find((entry) => entry.value === posture)?.label ?? posture;
}

/**
 * Where a run works. A task used to always create a fresh chat, which is right
 * for a summary and wrong for a task that keeps working on one thing: the
 * second run needs to see what the first one did.
 *
 * - `new` — a chat per run. Each run starts clean; the chat is its record.
 * - `same` — one chat the task keeps, appended to on every run, so runs build
 *   on each other. The run declines a fire while you are typing in that chat.
 * - `branch` — a copy of the previous run's chat, so the run sees that history
 *   without being able to change it. The first run has nothing to copy.
 */
export type ChatMode = 'new' | 'same' | 'branch';

/** New tasks start here, which is also what every task made before the choice
 *  existed does. */
export const DEFAULT_TASK_CHAT_MODE: ChatMode = 'new';

export const CHAT_MODES: Array<{
  value: ChatMode;
  label: string;
  hint: string;
}> = [
  {
    value: 'new',
    label: 'New chat',
    hint: 'Each run starts a fresh chat, so it works only from its instructions. The chat it leaves behind is the record of that run.',
  },
  {
    value: 'same',
    label: 'Same chat',
    hint: 'Every run continues one chat, so each run sees what the ones before it did. A run skips its turn while you are typing in that chat.',
  },
  {
    value: 'branch',
    label: 'Branch',
    hint: 'Each run copies the previous run\u2019s chat and works in the copy, so it has that history and cannot change it. The first run starts a new chat.',
  },
];

/** The mode a stored task runs in. Anything unrecognised — an older runtime
 *  that sends no field at all, or a newer one with a mode this build does not
 *  know — reads as `new`, the behaviour those tasks had. */
export function chatModeOf(task: { chat_mode?: ChatMode | string | null }): ChatMode {
  const mode = task.chat_mode;
  return CHAT_MODES.some((entry) => entry.value === mode) ? (mode as ChatMode) : DEFAULT_TASK_CHAT_MODE;
}

/** The label for a mode, falling back to the raw value rather than an empty
 *  cell if a newer runtime sends one this build has no name for. */
export function chatModeLabel(mode: string): string {
  return CHAT_MODES.find((entry) => entry.value === mode)?.label ?? mode;
}

/** The one-line explanation shown under the picker. */
export function chatModeHint(mode: string): string {
  return CHAT_MODES.find((entry) => entry.value === mode)?.hint ?? '';
}


/** True of every mode, so it is stated once rather than three times.
 *
 *  `ask_user_question` is a builtin toolset attached to every workspace and
 *  is not gated by permission mode, and any connected MCP server can raise an
 *  elicitation, so any mode can pause. What no longer holds is that it pauses
 *  indefinitely: the scheduler bounds the wait and then declines, so a run
 *  always reaches an end.
 *
 *  The hour is the runtime's `UNATTENDED_TIMEOUT_SECONDS`. It is spelled out
 *  here rather than fetched because it is guidance, not state -- but if that
 *  constant moves, this sentence has to move with it. */
export const PERMISSION_MODE_SHARED_NOTE =
  'Any mode can pause if the agent asks a question. A scheduled run waits an ' +
  'hour for you, then declines and finishes with what it has.';

/** The worktree fields a save should carry, given what is known about the
 *  project's Git state.
 *
 *  `projectIsGit` is `null` while the inspection has not answered -- it is
 *  pending, or it failed. Nothing is sent then: gating the fields on "known to
 *  be a repository" instead would send `worktree_enabled: false` and null the
 *  branch and base, so someone editing a worktree task's title before the
 *  answer arrived would silently turn the setting off and send its next run
 *  back into the project folder.
 *
 *  Once the answer is known the fields are always sent, including when the
 *  setting is off: turning it off has to travel too, or a task could never go
 *  back to its project folder.
 */
export function worktreeFieldsForSave(
  projectIsGit: boolean | null,
  enabled: boolean,
  branch: string,
  baseRef: string,
): Partial<Pick<CreateTaskBody, 'worktree_enabled' | 'worktree_branch' | 'worktree_base_ref'>> {
  if (projectIsGit === null) return {};
  const on = projectIsGit && enabled;
  return {
    worktree_enabled: on,
    worktree_branch: on ? branch.trim() || null : null,
    worktree_base_ref: on ? baseRef.trim() || null : null,
  };
}

/** The workspace to open a run's chat in.
 *
 *  A run of a task with `worktree_enabled` makes its chat in the task's
 *  checkout, which is a workspace of its own -- not in the project the task
 *  belongs to. Routing to the task's workspace therefore asked for a chat
 *  that workspace does not have, and the dock refused the route: every
 *  worktree task's "Open chat" was dead.
 *
 *  The run's own `chat_workspace_id` is read from the chat, so it is right
 *  even for history: runs made before the task had a checkout have their
 *  chats in the project and say so. The task's workspace is the fallback for
 *  a runtime that did not send one, which is also where such a chat would be.
 */
export function runChatWorkspaceId(
  run: Pick<ScheduledTaskRun, 'chat_workspace_id'>,
  taskWorkspaceId: string,
): string {
  return run.chat_workspace_id || taskWorkspaceId;
}

/** What opening a run's chat needs: where to go, and whether this Space has
 *  to adopt the folder first.
 *
 *  Carrying the right workspace id is not enough on its own. A checkout the
 *  Runtime made during an unattended run is not one of the Desktop's
 *  projects, and the chat dock only owns a route whose workspace is in the
 *  Space (`useFocusedChatUrlSync`); it also prunes panels for any other
 *  workspace. So navigating there did nothing at all until the folder is
 *  registered as a project — which is what `attach` asks the caller to do.
 *
 *  Registering by folder is safe to repeat: the Runtime resolves a folder to
 *  its one workspace row, and a worktree row keeps its identity, so the
 *  attach comes back with the same id the chat is already in.
 *
 *  `attach` is null when there is nothing to do — the Space already has the
 *  workspace — and also when the Runtime sent no folder for it. In that case
 *  the navigation is still returned rather than the button disabled: it is
 *  what the link did before, and the Space may yet learn the workspace.
 *
 *  `canAdopt` is false for an SSH Space, where this would not help: adopting
 *  a local folder gives it the Runtime's own workspace id, which is the id
 *  the chat is in, but a remote one is registered under an id the Desktop
 *  mints for itself. Navigating to that id would own the route and still not
 *  find the chat, so a remote Space keeps the plain navigation instead of
 *  gaining a project that cannot open it.
 */
export type RunChatTarget = {
  workspaceId: string;
  chatId: string;
  attach: { root: string; label: string } | null;
};

export function runChatTarget(
  run: Pick<ScheduledTaskRun, 'chat_id' | 'chat_workspace_id' | 'chat_workspace_root'>,
  task: Pick<ScheduledTask, 'workspace_id' | 'title'>,
  knownWorkspaceIds: readonly string[],
  canAdopt: boolean,
): RunChatTarget | null {
  if (!run.chat_id) return null;
  const workspaceId = runChatWorkspaceId(run, task.workspace_id);
  const root = run.chat_workspace_root;
  return {
    workspaceId,
    chatId: run.chat_id,
    // Named after the task, because that is what the folder is: the project
    // this task's runs work in.
    attach: canAdopt && root && !knownWorkspaceIds.includes(workspaceId)
      ? { root, label: task.title }
      : null,
  };
}

/** The `source_chat_id` a brand-new task should carry, from the seed the form
 *  was opened with.
 *
 *  It is what decides, later, whether a chat's scheduler tools may pause or
 *  delete the task: they act on the tasks stamped with their own chat and
 *  refuse the rest. The chat details card and `/schedule` seed the form with
 *  the chat they were opened from, and the card's one-click presets send the
 *  stamp directly -- so forwarding it here is what makes the pick-a-time form
 *  agree with them instead of quietly producing a task its own chat cannot
 *  touch.
 *
 *  A duplicate made on the Scheduled Tasks page carries the original's stamp
 *  in its seed, and that page strips it before seeding: the duplicate is a new
 *  task the user made there, and the chat behind the original has nothing to
 *  do with it.
 */
export function sourceChatFieldsForNewTask(
  prefill: { source_chat_id?: string | null } | null | undefined,
): { source_chat_id?: string } {
  const chatId = prefill?.source_chat_id;
  return chatId ? { source_chat_id: chatId } : {};
}

export type RunOutcome =
  | 'running'
  | 'success'
  | 'error'
  | 'skipped_missed'
  | 'cancelled'
  /** Started, then cut short by the host suspending - reported, but not
   *  counted against the task's failure budget. */
  | 'interrupted';

export interface ScheduledTask {
  id: string;
  workspace_id: string;
  title: string;
  prompt: string;
  schedule_type: ScheduleType;
  interval_seconds: number | null;
  cron_expression: string | null;
  execute_at: string | null;
  /** IANA timezone the cron/one-time schedule is evaluated in. */
  timezone: string | null;
  /** Model override for run chats; null inherits the workspace's last-used model. */
  llm_id: string | null;
  /** What the run is allowed to do without asking; null inherits the
   *  workspace's last-used mode. */
  permission_mode: PermissionMode | null;
  /** With permission_mode "edit", a review model approves each action — the
   *  composer's Auto. Sent and stored as the same pair the composer uses. */
  auto_mode?: boolean;
  /** Name the client shows for the workspace; the runtime only knows paths. */
  workspace_label: string | null;
  /** Legacy; see `DeliveryMode`. */
  delivery: DeliveryMode;
  /** Whether a finished run raises a native desktop notification. */
  notify_desktop: boolean;
  /** Whether this task's runs get a checkout of their own instead of working
   *  in the project folder. One worktree per task, made on the first run that
   *  needs it and reused by every run after. */
  worktree_enabled: boolean;
  /** Branch that checkout checks out; null names one after the task. */
  worktree_branch: string | null;
  /** What the branch is created from — branch, tag or commit; null is HEAD. */
  worktree_base_ref: string | null;
  /** The workspace row the checkout registered, once one exists — so the
   *  checkout can be opened like any other project. Null until the first run
   *  makes it, and again if Storage removes it. */
  worktree_workspace_id: string | null;
  status: TaskStatus;
  created_at: string;
  updated_at: string;
  execution_count: number;
  last_run_at: string | null;
  /** The chat this task was scheduled from, when it was scheduled from one.
   *  Distinct from `last_chat_id`, which is the chat a *run* created. */
  source_chat_id?: string | null;
  /** Where each run works: a fresh chat, this task's one chat, or a branch of
   *  the previous run's chat. Absent on tasks stored before the choice, which
   *  ran in a new chat — see `chatModeOf`. */
  chat_mode?: ChatMode;
  /** Chat created by the most recent run, for quick deep-linking. */
  last_chat_id: string | null;
  next_run_at: string | null;
  consecutive_failures: number;
  last_error: string | null;
  last_error_at: string | null;
  /** Derived server-side: an in-flight run is suspended on an approval or a
   *  question. The status alone still reads "active", which hides it. */
  awaiting_input?: boolean;
  /** Why this task's workspace cannot run it, or null when it can. Sent by
   *  the runtime, which owns the workspace rows and is what refuses a run;
   *  the desktop used to answer this from its own project list, and the two
   *  disagreed. */
  workspace_unavailable_reason?: string | null;
}

/** One entry of a run's bounded event log. */
export interface RunLogEntry {
  at: string;
  kind:
    | 'started'
    | 'error'
    | 'retry'
    | 'input_required'
    | 'interrupted'
    | 'finished'
    | string;
  message: string;
  // Machine-readable cause, present only on the entries that carry one. The
  // message alone cannot separate "the model refused" from "we never reached
  // it" — provider SDKs word both as "Connection error.".
  /** Exception class of the failure, e.g. `ConnectError`. */
  reason?: string;
  /** HTTP status the provider answered with, when it answered at all. */
  status_code?: number;
  /** Truncated provider error body. */
  error_body?: string;
  /** Retry ladder position, on `retry` entries. */
  attempt?: number;
  max_retries?: number;
  wait_seconds?: number;
  /** Set once the retry budget ran out. */
  exhausted?: boolean;
  /** How long the host was suspended, on `interrupted` entries. */
  suspended_seconds?: number;
}

/** One execution of a task. The chat is the full record of what happened. */
export interface ScheduledTaskRun {
  id: string;
  task_id: string;
  chat_id: string | null;
  /** The workspace this run's chat is in, which for a worktree task's run is
   *  the checkout rather than the task's project. Null when the runtime did
   *  not resolve one; `runChatWorkspaceId` says what to do then. */
  chat_workspace_id?: string | null;
  /** The folder of that workspace, so the Desktop can register a checkout
   *  the Runtime made on its own. Null when the runtime did not resolve one. */
  chat_workspace_root?: string | null;
  started_at: string;
  finished_at: string | null;
  outcome: RunOutcome;
  error: string | null;
  detail?: RunLogEntry[] | null;
}

// Request bodies for create / update

export interface CreateTaskBody {
  workspace_id: string;
  title: string;
  prompt: string;
  schedule_type: ScheduleType;
  interval_seconds?: number;
  cron_expression?: string;
  execute_at?: string;
  timezone?: string;
  llm_id?: string;
  permission_mode?: PermissionMode;
  /** With permission_mode "edit", a review model approves each action — the
   *  composer's Auto. Sent and stored as the same pair the composer uses. */
  auto_mode?: boolean;
  workspace_label?: string;
  delivery?: DeliveryMode;
  notify_desktop?: boolean;
  /** Give this task's runs a checkout of their own. */
  worktree_enabled?: boolean;
  /** Branch the checkout checks out; null names one after the task. */
  worktree_branch?: string | null;
  /** What that branch is created from; null is HEAD. */
  worktree_base_ref?: string | null;
  /** Where this was scheduled from, so that chat can say so afterwards. */
  source_chat_id?: string;
  /** Where each run works. Editable: it decides where the *next* run goes, and
   *  chats earlier runs made are left alone. */
  chat_mode?: ChatMode;
}

export type UpdateTaskBody = Partial<CreateTaskBody>;
