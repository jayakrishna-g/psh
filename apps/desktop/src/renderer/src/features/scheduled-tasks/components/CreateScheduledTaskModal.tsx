/**
 * CreateScheduledTaskModal — routines-style task creation dialog.
 *
 * Fields: instructions, workspace (pick an existing one or create a new one
 * inline), model, a segmented schedule picker, where each run's chat comes
 * from, and whether to raise a desktop notification.
 */

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { ChevronDown, Compass, FolderOpen, Loader2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { resolveValidLlmId, useStoreLlms } from '@/features/chat/hooks/use-llm-registry';
import { useDefaults } from '@/features/settings/lib/defaults-store';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Label } from '@/ui/label';
import { InstructionsField } from './InstructionsField';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/select';
import { Switch } from '@/ui/switch';
import { SegmentedControl } from '@/ui/segmented-control';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { useCreateTask, useResumeTask, useUpdateTask } from '../use-scheduled-tasks';
import { previewRuns } from '../api';
import {
  PRESET_HINTS,
  PRESET_LABELS,
  PRESET_ORDER,
  currentDateTimeValue,
  currentTimeValue,
  describeScheduleFields,
  parseCustomSchedule,
  presetInputFromTask,
  presetToSchedule,
  upcomingRunsLine,
  type SchedulePreset,
} from '../lib/schedule';
import { deriveTitle } from '../lib/derive-title';
import { scheduleCreateError } from '../lib/create-error';
import {
  DEFAULT_NOTIFY_DESKTOP,
  DEFAULT_TASK_CHAT_MODE,
  DEFAULT_TASK_DELIVERY,
  DEFAULT_TASK_POSTURE,
  CHAT_MODES,
  TASK_POSTURES,
  chatModeHint,
  chatModeOf,
  postureFields,
  postureOf,
  sourceChatFieldsForNewTask,
  worktreeFieldsForSave,
  PERMISSION_MODE_SHARED_NOTE,
  type ChatMode,
  type TaskPosture,
  type ScheduledTask,
} from '../types';
import { cn } from '@/lib/utils';

/** Sentinel Select values — Radix items cannot hold an empty string. */
const WORKSPACE_DEFAULT_MODEL = 'workspace_default';
const CREATE_EXPLORATION_WORKSPACE = '__create_exploration_workspace__';

/** One field the way T3's forms lay one out: the label over its control. */
function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor={htmlFor} className="block">
        {label}
      </Label>
      {children}
    </div>
  );
}

/** The machine's zone first, then the full IANA list where the browser
 *  exposes it (Electron does). Falls back to a small common set. */
function buildTimezoneOptions(current: string): string[] {
  const supported =
    typeof Intl.supportedValuesOf === 'function'
      ? (Intl.supportedValuesOf('timeZone') as string[])
      : ['UTC', 'America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Shanghai'];
  return [current, ...supported.filter((z) => z !== current)];
}

const WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
  { value: 0, label: 'Sunday' },
];

interface CreateScheduledTaskModalProps {
  runtimeUrl: string;
  onClose: () => void;
  /** When set, the dialog reschedules this task (PATCH + resume) instead of
   * creating a new one — e.g. turning a finished one-time task into a daily. */
  task?: ScheduledTask | null;
  /** Seeds a *new* task from a duplicate or a template. Unlike `task`, this
   *  still creates rather than updates. */
  prefill?: Partial<ScheduledTask> | null;
  /** Called once a task has actually been created. `onClose` fires for a
   *  cancel too, so a caller that needs to go somewhere afterwards cannot
   *  use it to tell saving apart from giving up. */
  onCreated?: () => void;
}

/**
 * Why this is not inlined at the two call sites: the React Compiler cannot
 * lower a value block -- a ternary, `&&`, optional chaining -- inside a
 * try/catch, and a single bailout leaves the whole component unoptimized.
 */
function projectCreationError(err: unknown): string {
  return err instanceof Error ? err.message : 'Could not create the project.';
}

/**
 * A fold's heading, T3's section header: the name, a rule across, and the
 * values it holds while it is closed.
 */
function FoldTrigger({ label, summary }: { label: string; summary: string }) {
  return (
    <CollapsibleTrigger
      className="group flex h-8 w-full cursor-pointer items-center gap-2 rounded-md text-left text-xs font-medium text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <span className="shrink-0">{label}</span>
      <span aria-hidden className="h-px min-w-2 flex-1 bg-border/70" />
      <span className="max-w-[60%] truncate font-normal group-data-panel-open:hidden">
        {summary}
      </span>
      <ChevronDown
        aria-hidden
        className="size-3 shrink-0 -rotate-90 transition-transform group-data-panel-open:rotate-0"
      />
    </CollapsibleTrigger>
  );
}

/** T3's on/off row: the sentence on the left, its switch on the right. */
const SWITCH_ROW_CLASS =
  'flex cursor-pointer items-center justify-between gap-3 rounded-md border border-border/70 px-3 py-2.5 text-sm dark:border-transparent dark:bg-white/[0.035]';

/** How many upcoming runs the schedule preview lists. */
const UPCOMING_RUNS_SHOWN = 3;

export function CreateScheduledTaskModal({
  runtimeUrl,
  onClose,
  task = null,
  prefill = null,
  onCreated,
}: CreateScheduledTaskModalProps) {
  const queryClient = useQueryClient();
  const spaceOwner = useSpaceActionOwner(['scheduled-task-create-project']);
  const createTask = useCreateTask(runtimeUrl);
  const updateTask = useUpdateTask(runtimeUrl);
  const resumeTask = useResumeTask(runtimeUrl);
  const workspacesQuery = useWorkspaces();
  const workspaces = useMemo(
    () => workspacesQuery.data ?? [],
    [workspacesQuery.data],
  );
  // The same registry the chat composer uses: display names ("Kimi K3") and
  // automatic pickup of newly published models.
  const llmsQuery = useStoreLlms(runtimeUrl);
  // Memoised so the empty fallback is the same array each render. A bare
  // `?? []` is a new array every time the query has no data yet, so every
  // memo below that reads `models` recomputed on every render.
  const models = useMemo(() => llmsQuery.data ?? [], [llmsQuery.data]);

  // `task` edits an existing row; `prefill` seeds a new one (duplicate or
  // template). Both feed the same form state — only the submit path differs.
  const seed = task ?? prefill ?? null;
  // Only read a schedule off a seed that carries one. A seed can be partial --
  // `/schedule` sends just the project and the instructions -- and deriving
  // from that lands on "Custom" with an empty expression, which is the one
  // preset that asks the user to write something before they can save.
  const initialSchedule = seed?.schedule_type
    ? presetInputFromTask(seed as ScheduledTask)
    : null;
  const [title, setTitle] = useState(seed?.title ?? '');
  const [instructions, setInstructions] = useState(seed?.prompt ?? '');
  const [workspaceId, setWorkspaceId] = useState(seed?.workspace_id ?? '');
  const [llmId, setLlmId] = useState(seed?.llm_id ?? '');
  // Auto by default: it is the one posture that both acts and finishes with
  // nobody watching -- plain "edit" would wait for an approval that is not
  // coming, and "plan" cannot act at all.
  const [posture, setPosture] = useState<TaskPosture>(
    seed ? postureOf(seed) : DEFAULT_TASK_POSTURE,
  );
  const [timezone, setTimezone] = useState(
    seed?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [preset, setPreset] = useState<SchedulePreset>(initialSchedule?.preset ?? 'daily');
  // Both time fields open on the current time rather than a blank or an
  // arbitrary hour, so the picker shows a real starting point.
  const [time, setTime] = useState(initialSchedule?.time || currentTimeValue());
  const [weekday, setWeekday] = useState(initialSchedule?.weekday ?? 1);
  const [customSchedule, setCustomSchedule] = useState(initialSchedule?.customSchedule ?? '');
  const [executeAt, setExecuteAt] = useState(
    initialSchedule?.executeAt || currentDateTimeValue(),
  );
  // A seed without a mode is a task made before the choice existed (or a
  // template), and those ran in a new chat.
  const [chatMode, setChatMode] = useState<ChatMode>(
    seed ? chatModeOf(seed) : DEFAULT_TASK_CHAT_MODE,
  );
  const [notifyDesktop, setNotifyDesktop] = useState(seed?.notify_desktop ?? DEFAULT_NOTIFY_DESKTOP);
  // A checkout of the task's own, so a run that writes files never edits the
  // project folder. Off by default, like every other setting a new task does
  // not need: most tasks read and report, and a worktree for those is disk
  // spent on nothing.
  const [worktreeEnabled, setWorktreeEnabled] = useState(seed?.worktree_enabled ?? false);
  const [worktreeBranch, setWorktreeBranch] = useState(seed?.worktree_branch ?? '');
  const [worktreeBaseRef, setWorktreeBaseRef] = useState(seed?.worktree_base_ref ?? '');
  const [formError, setFormError] = useState<string | null>(null);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);

  // Scheduled runs open a fresh chat, so they should start from the same model
  // a new chat would: preselect the composer's default as soon as the registry
  // resolves. (It also covers workspaces with no history, where the runtime has
  // no "last used model" to inherit and the run would fail at agent build.)
  //
  // "The same model a new chat would" means the user's Default model from
  // Settings -- what New chat reads. Resolving without it silently
  // preselected a different model, so anyone who had chosen a default got a
  // different model here than in chat. `resolveValidLlmId` falls back to the
  // first available model when the setting is Automatic.
  const defaults = useDefaults();
  const defaultLlmId = useMemo(
    () => resolveValidLlmId(models, defaults.llmId),
    [models, defaults.llmId],
  );
  // Derived rather than written back into state by an effect: a new task
  // with nothing picked runs on the workspace's own model. Writing it to
  // state only to read it again costs a second render per load.
  const effectiveLlmId = llmId || (task ? '' : defaultLlmId);
  // Closed for a new task, where everything inside is a default. Open when
  // editing: those values are the user's own choices, not defaults, and a
  // fold would hide the settings they came to change.
  const [runOpen, setRunOpen] = useState(Boolean(task));
  const [finishOpen, setFinishOpen] = useState(Boolean(task));

  // What the fold is hiding, said on its own row. The point of folding these
  // is that their defaults are usually right -- which only helps if you can
  // see what the defaults are without opening it.
  const runSummary = useMemo(() => {
    const parts: string[] = [];
    const postureOption = TASK_POSTURES.find((m) => m.value === posture);
    if (postureOption) parts.push(postureOption.label);
    const model = models.find((m) => m.llm_id === effectiveLlmId);
    parts.push(model ? (model.display_name || model.model_name || model.llm_id) : 'Default model');
    // Worth carrying on the closed row: whether a run writes to the project
    // folder is not something to find out by opening a fold.
    if (worktreeEnabled) parts.push('Own worktree');
    // Only when it is not the default: the fold's row has to stay one line,
    // and "New chat" on every task would push the model out of it.
    if (chatMode !== DEFAULT_TASK_CHAT_MODE) {
      parts.push(CHAT_MODES.find((m) => m.value === chatMode)?.label ?? chatMode);
    }
    return parts.join(' · ');
  }, [models, effectiveLlmId, posture, worktreeEnabled, chatMode]);
  const finishSummary = notifyDesktop ? 'Desktop notification' : 'No notification';
  const [freshWorkspaceIds, setFreshWorkspaceIds] = useState<string[]>([]);
  const workspaceIsFresh = freshWorkspaceIds.includes(workspaceId);

  // A worktree only exists for a Git repository. `null` means the runtime has
  // not answered yet; a project being added from a folder is a repository by
  // construction, so it does not wait.
  const selectedWorkspace = workspaces.find((ws) => ws.id === workspaceId);
  const projectIsGit =
    workspaceIsFresh || freshWorkspaceIds.includes(workspaceId)
      ? true
      : (selectedWorkspace?.is_git_repository ?? null);
  const worktreeProjectChecking = Boolean(workspaceId) && projectIsGit === null;
  // Unknown because the check itself failed, not because it is still running.
  // Both leave the setting alone on save; only the copy differs, and saying
  // "checking" of something that already gave up reads as a hang.
  const worktreeCheckFailed = worktreeProjectChecking && Boolean(selectedWorkspace?.git_error);
  const projectSupportsWorktree = projectIsGit === true;

  const adoptNewWorkspace = (id: string) => {
    setFreshWorkspaceIds((prev) => [...prev, id]);
    setWorkspaceId(id);
    if (!llmId && defaultLlmId) setLlmId(defaultLlmId);
  };

  // Scheduled tasks are often kept in a project of their own, so both ways of
  // making one work without leaving the form: pick a folder (same flow as
  // "Add project") or spin up an Exploration project.
  const createWorkspaceFromFolder = async () => {
    setFormError(null);
    // The picker runs before the `try` because optional chaining is a value
    // block, which the compiler cannot lower inside a try statement.
    const electron = getElectronAPI();
    const folder = electron?.selectFolder ? await electron.selectFolder() : null;
    // Nothing has started yet, so there is no spinner to clear.
    if (!folder) return;
    setCreatingWorkspace(true);
    try {
      const created = await getElectronAPI().initWorkspace(folder, null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
      adoptNewWorkspace(created.workspaceId);
    } catch (err) {
      setFormError(projectCreationError(err));
    }
    // Not a `finally` block: the React Compiler cannot lower a try statement
    // that has one and bails out of the entire component. `catch` swallows
    // rather than rethrows, so this line is reached on both paths.
    setCreatingWorkspace(false);
  };

  const createExplorationWorkspace = async () => {
    setFormError(null);
    // The Space that authorized the creation is captured now, not at
    // completion: switching machines mid-create must not land the project on
    // whichever one happens to be active when the call returns.
    const lease = spaceOwner.tryCapture();
    if (!lease) {
      setFormError('Connect a Space before creating a project.');
      return;
    }
    setCreatingWorkspace(true);
    try {
      const created = await getElectronAPI().ensureDefaultWorkspace({
        category: 'general',
        owner: lease.owner,
      });
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
      adoptNewWorkspace(created.workspaceId);
    } catch (err) {
      setFormError(projectCreationError(err));
    }
    setCreatingWorkspace(false);
  };

  const needsTime =
    preset === 'daily' || preset === 'weekdays' || preset === 'weekly';

  /** A finished one-time task is being turned back into a live schedule. */
  const revivesTask = task?.status === 'completed';

  /** The name this form shows for a workspace, sent along so notifications
   *  can use it — the runtime only knows the path. */
  // What the task will be called if the name is left blank.
  const derivedTitle = deriveTitle(instructions);

  const workspaceLabelFor = (id: string): string | undefined => {
    const ws = workspaces.find((w) => w.id === id);
    return ws?.label || ws?.workspace_root || undefined;
  };

  // Upcoming fire times for whatever the schedule controls currently say.
  // Debounced because the Custom field previews on every keystroke.
  const scheduleFields = useMemo(() => {
    const parsed = presetToSchedule({ preset, time, weekday, customSchedule, executeAt });
    return parsed.ok ? { ...parsed.fields, timezone } : null;
  }, [preset, time, weekday, customSchedule, executeAt, timezone]);

  const timezoneOptions = useMemo(
    () => buildTimezoneOptions(Intl.DateTimeFormat().resolvedOptions().timeZone),
    [],
  );
  const [upcoming, setUpcoming] = useState<string[]>([]);
  // What the panel shows. A manual task has no upcoming runs, and a schedule
  // the form cannot parse yet has none either -- both used to be expressed by
  // clearing the state, which is the same answer computed a render later.
  // Three is enough to read the pattern -- daily, weekdays, the odd gap -- and
  // five made the preview the tallest thing in the form.
  const upcomingRuns =
    !scheduleFields || scheduleFields.schedule_type === 'manual'
      ? []
      : upcoming.slice(0, UPCOMING_RUNS_SHOWN);
  useEffect(() => {
    // No clearing here: `upcomingRuns` below is already empty for these,
    // and a synchronous setState in an effect costs a cascading render.
    if (!scheduleFields || scheduleFields.schedule_type === 'manual') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void previewRuns(runtimeUrl, scheduleFields).then((times) => {
        if (!cancelled) setUpcoming(times);
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [runtimeUrl, scheduleFields]);

  const customPreview = useMemo(() => {
    const parsed = parseCustomSchedule(customSchedule);
    return parsed.ok
      ? { ok: true as const, summary: describeScheduleFields(parsed.fields) }
      : { ok: false as const, error: parsed.error };
  }, [customSchedule]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!instructions.trim()) return;
    if (!workspaceId) {
      setFormError('Pick the project this task should run in.');
      return;
    }
    if (workspaceIsFresh && !llmId) {
      // The model picker lives in the fold, so saying why Create did nothing
      // is no use unless the field it names is on screen.
      setRunOpen(true);
      setFormError(
        'Pick a model — this project is new, so there is no previous chat to inherit one from.',
      );
      return;
    }
    const schedule = presetToSchedule({
      preset,
      time,
      weekday,
      customSchedule,
      executeAt,
    });
    if (!schedule.ok) {
      setFormError(schedule.error);
      return;
    }

    const onError = (err: unknown) => {
      setFormError(scheduleCreateError(err));
    };

    const common = {
      title: title.trim() || deriveTitle(instructions),
      prompt: instructions.trim(),
      // The runtime has no workspace label of its own, so notifications would
      // otherwise name the workspace by id or by a UUID folder. Send the name
      // shown here.
      workspace_label: workspaceLabelFor(workspaceId),
      delivery: DEFAULT_TASK_DELIVERY,
      notify_desktop: notifyDesktop,
      timezone,
      ...(effectiveLlmId ? { llm_id: effectiveLlmId } : {}),
      ...postureFields(posture),
      chat_mode: chatMode,
      ...schedule.fields,
      // Gated on the project during submit as well as in the UI, so a task
      // can never be saved asking for a worktree of a folder with no Git --
      // and sent at all only once that is known, so an edit saved while the
      // inspection is pending does not turn the setting off by omission.
      ...worktreeFieldsForSave(projectIsGit, worktreeEnabled, worktreeBranch, worktreeBaseRef),
    };

    if (task) {
      updateTask.mutate(
        { taskId: task.id, body: common },
        {
          // Reviving a finished task has to resume it; a plain edit must leave
          // status alone, or editing a paused task would silently restart it.
          onSuccess: () =>
            revivesTask
              ? resumeTask.mutate(task.id, { onSuccess: onClose, onError })
              : onClose(),
          onError,
        },
      );
      return;
    }

    createTask.mutate({
      workspace_id: workspaceId,
      ...sourceChatFieldsForNewTask(prefill),
      ...common,
    }, {
      onSuccess: () => {
        onClose();
        onCreated?.();
      },
      onError,
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[85vh] max-w-lg flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="p-6 pb-4">
          <DialogTitle>
            {!task
              ? 'New scheduled task'
              : revivesTask
                ? 'Schedule again'
                : 'Edit scheduled task'}
          </DialogTitle>
          <DialogDescription>
            {revivesTask
              ? 'This task has finished. Give it a new schedule to start it running again.'
              : task
                ? 'Changes apply from the next run. Past runs and their chats are kept.'
                : 'Each run works from your instructions, in a chat you can open later.'}
          </DialogDescription>
        </DialogHeader>

        {/* The fields scroll; the header and the buttons do not. With
            Advanced open the form outgrows the dialog, and scrolling the
            whole thing put Create several hundred pixels below the fold.
            The scroll lives inside rather than on a sticky footer: the
            dialog is glass, and a footer would need either a solid band
            or a second backdrop layer to hide what scrolls beneath it. */}
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 pb-6 pt-1">
          {/* Instructions */}
          {/* First, as it is what the task is called everywhere. Optional: left
              blank, it is named after the instructions, and the placeholder
              shows that name as you type. */}
          <Field label="Name" htmlFor="task-title">
            <Input
              id="task-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              // The placeholder is the name this task will actually get, not
              // an example of one: leaving the field blank was quietly naming
              // tasks after their prompt, and nothing here said so.
              placeholder={derivedTitle || 'Morning MR summary'}
              className="h-8"
            />
            {derivedTitle && !title.trim() && (
              <p className="text-2xs text-muted-foreground">
                Used in the list and the notification.
              </p>
            )}
          </Field>
          <div className="space-y-2">
            <Label htmlFor="task-instructions">Instructions</Label>
            <InstructionsField
              id="task-instructions"
              value={instructions}
              onChange={setInstructions}
              runtimeUrl={runtimeUrl}
              workspaceId={workspaceId}
              placeholder="Summarize my open merge requests and highlight anything waiting on me…"
              className="min-h-24 resize-none"
              required
            />
          </div>

          {/* Project — the app's word for a workspace since Spaces landed. */}
          <Field label="Project">
            <div className="flex items-center gap-1.5">
              <Select
                value={workspaceId}
                onValueChange={(value) => {
                  if (value === CREATE_EXPLORATION_WORKSPACE) {
                    void createExplorationWorkspace();
                    return;
                  }
                  setWorkspaceId(value);
                }}
                disabled={!!task || creatingWorkspace}
              >
                <SelectTrigger className="h-8 flex-1">
                  <SelectValue
                    placeholder={
                      creatingWorkspace
                        ? 'Creating project…'
                        : workspacesQuery.isLoading
                          ? 'Loading projects…'
                          : 'Select a project'
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {workspaces.map((ws) => (
                    <SelectItem key={ws.id} value={ws.id}>
                      {ws.label || ws.workspace_root}
                    </SelectItem>
                  ))}
                  {/* Opening a local folder lives on the button beside this
                      picker; only the folder-less option needs a row here. */}
                  <SelectItem value={CREATE_EXPLORATION_WORKSPACE}>
                    <span className="flex items-center gap-1.5">
                      <Compass className="size-3.5" />
                      New Exploration workspace (General)
                    </span>
                  </SelectItem>
                </SelectContent>
              </Select>
              {/* Same action as the dropdown entry, one click closer. */}
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="size-8 shrink-0"
                title="Open a local folder as a new project"
                aria-label="Open a local folder as a new project"
                disabled={!!task || creatingWorkspace}
                onClick={() => void createWorkspaceFromFolder()}
              >
                {creatingWorkspace ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <FolderOpen className="size-3.5" />
                )}
              </Button>
            </div>
            {task ? (
              <p className="text-xs text-muted-foreground">
                A task stays in the workspace it was created in — its past runs
                live there as chats.
              </p>
            ) : (
              !workspacesQuery.isLoading
              && workspaces.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  No workspaces on this machine yet — use the folder button to add one.
                </p>
              )
            )}
          </Field>

          {/* Schedule */}
          <Field label="Schedule">
            <SegmentedControl
              ariaLabel="Schedule"
              value={preset}
              onValueChange={setPreset}
              options={PRESET_ORDER.map((p) => ({ value: p, label: PRESET_LABELS[p] }))}
              // Full width like the fields around it; each preset grows from
              // its own width, so the long names keep their padding.
              className="w-full"
              itemClassName="flex-auto px-2.5 text-xs"
            />

            {/* Detail row — only the presets that need one show it. */}
            {(needsTime || preset === 'once' || preset === 'custom_cron') && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {needsTime && (
                  <>
                    <span className="text-sm text-muted-foreground">At</span>
                    <Input
                      type="time"
                      value={time}
                      onChange={(e) => setTime(e.target.value)}
                      // Wide enough for the native control's AM/PM and clock
                      // affordance, which w-28 clipped.
                      className="h-8 w-36"
                      aria-label="Time of day"
                    />
                  </>
                )}
                {preset === 'weekly' && (
                  <>
                    <span className="text-sm text-muted-foreground">On</span>
                    <Select
                      value={String(weekday)}
                      onValueChange={(v) => setWeekday(Number(v))}
                    >
                      <SelectTrigger className="h-8 w-32">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {WEEKDAYS.map((d) => (
                          <SelectItem key={d.value} value={String(d.value)}>
                            {d.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </>
                )}
                {preset === 'once' && (
                  <Input
                    type="datetime-local"
                    value={executeAt}
                    onChange={(e) => setExecuteAt(e.target.value)}
                    className="h-8 w-60"
                    aria-label="Run once at"
                  />
                )}
                {preset === 'custom_cron' && (
                  <Input
                    value={customSchedule}
                    onChange={(e) => setCustomSchedule(e.target.value)}
                    placeholder="every 5 minutes — or 0 9 * * 1-5"
                    className="h-8 flex-1 text-xs"
                    aria-label="Custom schedule"
                  />
                )}
              </div>
            )}
            {/* Resolve as they type: the Custom field takes two very different
                syntaxes, so echo back what it actually parsed to. */}
            {preset === 'custom_cron' && customSchedule.trim() ? (
              customPreview.ok ? (
                <p className="text-xs text-success">{customPreview.summary}</p>
              ) : (
                <p className="text-xs text-muted-foreground">{customPreview.error}</p>
              )
            ) : upcomingRuns.length > 0 ? null : (
              // Only while there is no preview: "Runs every day at the time
              // you pick" is the preview below, said less precisely.
              <p className="text-xs text-muted-foreground">{PRESET_HINTS[preset]}</p>
            )}

            {/* What this schedule actually means, computed by the runtime's
                own trigger so the preview cannot disagree with what fires.
                One line, not a list: the form has to fit closed without
                scrolling, and a three-row card was its tallest block. */}
            {upcomingRuns.length > 0 && (
              <p className="text-xs tabular-nums text-muted-foreground">
                <span className="text-foreground">Next:</span> {upcomingRunsLine(upcomingRuns)}
              </p>
            )}
          </Field>

          {/* Two folds, each named for the question it answers. Folded
              because their defaults are usually right; each carries its
              values on its row so they can be read without opening it. */}
          <div className="space-y-2">
          <Collapsible open={runOpen} onOpenChange={setRunOpen}>
            <FoldTrigger label="How it runs" summary={runSummary} />
            <CollapsibleContent>
              <div className="space-y-6 pb-4 pt-3">
          {/* A brand-new workspace has no last-used model to fall back on;
              the line under the picker says so. */}
          <Field label="Model">
            <Select value={effectiveLlmId || WORKSPACE_DEFAULT_MODEL} onValueChange={(v) => setLlmId(v === WORKSPACE_DEFAULT_MODEL ? "" : v)}>
              <SelectTrigger className="h-8">
                <SelectValue
                  placeholder={
                    llmsQuery.isLoading ? 'Loading models…' : 'Select a model'
                  }
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={WORKSPACE_DEFAULT_MODEL}>
                  Use the workspace&apos;s last model
                </SelectItem>
                {models.map((m) => (
                  <SelectItem key={m.llm_id} value={m.llm_id}>
                    {m.display_name || m.model_name || m.llm_id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {workspaceIsFresh && (
              <p className="text-xs text-muted-foreground">
                {llmId
                  ? 'A new project has no previous chats, so runs use the model picked here.'
                  : 'Pick a model — a new project has no previous chat to inherit one from.'}
              </p>
            )}
          </Field>

          {/* The composer's question, asked of a run nobody will be watching.
              Same four answers and the same words, so the posture a task runs
              under means what it means in a chat. */}
          <Field label="Approvals">
            <SegmentedControl
              ariaLabel="Who approves each action"
              value={posture}
              onValueChange={(value) => setPosture(value as TaskPosture)}
              options={TASK_POSTURES.map((mode) => ({
                value: mode.value,
                label: mode.label,
              }))}
            />
            <p
              className={cn(
                'text-xs',
                // Only "Ask me" is a warning here: it is the one answer whose
                // consequence unattended is that nothing happens.
                posture === 'edit' ? 'text-warning' : 'text-muted-foreground',
              )}
            >
              {TASK_POSTURES.find((m) => m.value === posture)?.hint}
            </p>
            <p className="text-xs text-muted-foreground">
              {PERMISSION_MODE_SHARED_NOTE}
            </p>
          </Field>

          {/* Where the run does its work. A run creates a chat in the project
              and the agent works in that folder, so a task that writes files
              edits what you are working on -- which a checkout of its own
              avoids. Named for the consequence, not the Git mechanism.

              Only offered for a Git project: a worktree of a plain folder
              cannot exist, and offering it once produced tasks whose every run
              failed with "Workspace is not a Git repository". */}
          <Field label="Where it works">
            {projectSupportsWorktree ? (
              <>
                <label className={SWITCH_ROW_CLASS}>
                  <span>Use a worktree of its own</span>
                  <Switch checked={worktreeEnabled} onCheckedChange={setWorktreeEnabled} />
                </label>
                {!worktreeEnabled && (
                  <p className="text-xs text-muted-foreground">
                    Runs work in the project folder itself, so anything they change
                    is in your working copy.
                  </p>
                )}
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                {worktreeCheckFailed
                  ? 'Could not check whether this project is a Git repository. Saving leaves this setting as it is.'
                  : worktreeProjectChecking
                    ? 'Checking whether this project is a Git repository…'
                    : 'This project is not a Git repository, so runs work in its folder and their changes land in your working copy.'}
              </p>
            )}
            {projectSupportsWorktree && worktreeEnabled && (
              <>
                <div className="flex items-center gap-2 pt-1">
                  <Input
                    value={worktreeBranch}
                    onChange={(e) => setWorktreeBranch(e.target.value)}
                    placeholder="Branch — named after the task if left empty"
                    aria-label="Worktree branch"
                    className="h-8 flex-1"
                    // The checkout already exists: its branch is where the
                    // commits are, and moving it would lose them.
                    disabled={Boolean(task?.worktree_workspace_id)}
                  />
                  <Input
                    value={worktreeBaseRef}
                    onChange={(e) => setWorktreeBaseRef(e.target.value)}
                    placeholder="From — HEAD"
                    aria-label="Worktree base branch or commit"
                    className="h-8 w-32"
                    disabled={Boolean(task?.worktree_workspace_id)}
                  />
                </div>
                <p className="text-xs text-muted-foreground">
                  {task?.worktree_workspace_id
                    ? 'This task already has a worktree, so its branch and base are fixed. Runs reuse it, so each one sees what the last one did.'
                    : 'Made on the first run and reused by every run after, so each run sees what the last one did. Until then the project folder is untouched.'}
                </p>
              </>
            )}
          </Field>
          {/* Where the run works. Beside the model and the posture because it
              is the third thing that decides what a run can do: a new chat has
              only the instructions, "same chat" carries every earlier run, and
              "branch" carries the last one without being able to change it. */}
          <Field label="Chat">
            <SegmentedControl
              ariaLabel="Where each run works"
              value={chatMode}
              onValueChange={(value) => setChatMode(value as ChatMode)}
              options={CHAT_MODES.map((mode) => ({
                value: mode.value,
                label: mode.label,
              }))}
            />
            <p className="text-xs text-muted-foreground">{chatModeHint(chatMode)}</p>
          </Field>

            {/* A missed run is made up once when the machine wakes, so the
                times above are a best case. The fix is prompt-side -- the run
                cannot know it is late unless the instructions ask it to
                check -- so the advice sits with the schedule that caused it. */}
            {/* Times above are evaluated in this zone; it defaults to the
                machine's but a task may belong to another. The sleep caveat
                sits with it: a missed run is made up once on wake, and only
                the instructions can make a run check whether it is late. */}
            {preset !== 'manual' && (
              <Field label="Time zone">
                <Select value={timezone} onValueChange={setTimezone}>
                  <SelectTrigger className="h-8" aria-label="Time zone">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {timezoneOptions.map((zone) => (
                      <SelectItem key={zone} value={zone}>
                        {zone.replace(/_/g, ' ')}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  If the machine is asleep at that time, the run happens once when it
                  wakes — possibly hours late. If timing matters, say so in the
                  instructions.
                </p>
              </Field>
            )}

              </div>
            </CollapsibleContent>
          </Collapsible>

          <Collapsible open={finishOpen} onOpenChange={setFinishOpen}>
            <FoldTrigger label="When it finishes" summary={finishSummary} />
            <CollapsibleContent>
              <div className="space-y-6 pb-4 pt-3">
          {/* Notification channels. The run always leaves a chat behind; these
              only choose how the user hears about it. */}
          {/* Its heading is the fold's, so the group is named for screen
              readers rather than labelled twice on screen. */}
          <div className="space-y-2.5" role="group" aria-label="When it finishes">
            <label className={SWITCH_ROW_CLASS}>
              <span>Show a desktop notification</span>
              <Switch
                checked={notifyDesktop}
                onCheckedChange={(checked) => setNotifyDesktop(checked === true)}
              />
            </label>
            <p className="text-xs text-muted-foreground">
              Every run is saved as a chat in the workspace either way.
            </p>
          </div>



              </div>
            </CollapsibleContent>
          </Collapsible>
          </div>

          </div>

          {/* Beside the button it explains, so it is on screen whenever
              Create is -- including with the fields scrolled. */}
          {formError && <p className="px-6 pb-4 text-xs text-destructive">{formError}</p>}

          <DialogFooter className="rounded-b-[calc(var(--radius-2xl)-1px)] border-t bg-muted/72 px-6 py-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onClose}
              disabled={createTask.isPending || updateTask.isPending || resumeTask.isPending}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={
                createTask.isPending
                || updateTask.isPending
                || resumeTask.isPending
                || !instructions.trim()
              }
            >
              {createTask.isPending || updateTask.isPending || resumeTask.isPending ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  Saving…
                </>
              ) : !task ? (
                'Create task'
              ) : revivesTask ? (
                'Save schedule'
              ) : (
                'Save changes'
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
