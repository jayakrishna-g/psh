/**
 * "Hand off" — move this Chat and its project to another Space.
 *
 * The user picks a connected Space; its Runtime decides where the project goes
 * (the copy it already has, the project's original folder, or a fresh copy).
 * Electron main checks both machines (preflight), then streams the project and
 * the Chat to the target Runtime and reports progress; on success the moved
 * Chat opens in the target Space. Mounted per opening so a closed dialog
 * leaves no state.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightIcon, CircleCheckIcon, LoaderCircleIcon } from 'lucide-react';
import {
  HANDOFF_PHASES,
  type HandoffPhase,
  type HandoffPreflight,
  type HandoffProgress,
} from '@shared/handoff-types';
import type { SpaceSummary } from '@shared/space-types';
import { getElectronAPI } from '@/lib/rpc';
import { formatBytes } from '@/lib/format-bytes';
import { queryKeys } from '@/lib/query-keys';
import { cn } from '@/lib/utils';
import { desktopStreamManager } from '@/lib/desktop-stream-manager';
import { useUser } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { useSpaceNavigation } from '@/features/spaces/SpaceNavigationProvider';
import { SpaceIcon } from '@/features/spaces/components/SpaceIcon';
import { notify } from '@/features/notifications/notification-toast';
import { Button } from '@/ui/button';
import { Checkbox } from '@/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/ui/form-field';
import { Progress } from '@/ui/progress';
import { handoffErrorMessage } from '../lib/handoff-errors';
import { settle } from '@/lib/settle';

type HandoffDialogProps = {
  workspaceId: string;
  chatId: string;
  onClose: () => void;
};

const MAX_TOAST_WARNINGS = 3;

type Stage = { kind: 'choose' } | { kind: 'running'; progress: HandoffProgress | null } | { kind: 'failed'; message: string };

function newHandoffId(): string {
  return `handoff_${crypto.randomUUID()}`;
}

function SpaceOption({ space, selected, onSelect, onConnect, connecting }: {
  space: SpaceSummary;
  selected: boolean;
  onSelect: () => void;
  onConnect: () => void;
  connecting: boolean;
}) {
  const { t } = useTranslation('chat');
  const detail = space.connection ? `${space.connection.user}@${space.connection.host}` : t('handoff_this_machine');
  return (
    <div
      className={cn(
        'flex items-center gap-3 rounded-lg border px-3 py-2',
        selected ? 'border-primary bg-primary/5' : 'border-border',
      )}
    >
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        disabled={!space.connected}
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-3 text-left disabled:cursor-default"
      >
        <span
          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-foreground"
          style={{ backgroundColor: `${space.color}66` }}
        >
          <SpaceIcon name={space.icon} className="size-4" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium" title={space.name}>{space.name}</span>
          <span className="block truncate text-xs text-muted-foreground" title={detail}>{detail}</span>
        </span>
      </button>
      {!space.connected && (
        <Button type="button" variant="outline" size="xs" className="shrink-0" disabled={connecting} onClick={onConnect}>
          {connecting && <LoaderCircleIcon size="1em" className="animate-spin" />}
          {connecting ? t('handoff_connecting') : t('handoff_connect')}
        </Button>
      )}
    </div>
  );
}

function PhaseList({ progress, targetName }: { progress: HandoffProgress | null; targetName: string }) {
  const { t } = useTranslation('chat');
  const current = progress ? HANDOFF_PHASES.indexOf(progress.phase) : 0;
  const transfer = progress?.phase === 'transferring' ? progress : null;
  return (
    <ol className="flex flex-col gap-2" aria-live="polite">
      {HANDOFF_PHASES.map((phase: HandoffPhase, index) => {
        const done = index < current;
        const active = index === current;
        return (
          <li key={phase} className={cn('flex flex-col gap-1.5 text-sm', !done && !active && 'text-muted-foreground')}>
            <span className="flex items-center gap-2">
              {done ? <CircleCheckIcon className="size-4 text-primary" />
                : active ? <LoaderCircleIcon className="size-4 animate-spin" />
                  : <span className="size-4 rounded-full border border-border" />}
              {t(`handoff_phase_${phase}`, { space: targetName })}
            </span>
            {active && transfer && transfer.total ? (
              <span className="flex items-center gap-3 pl-6">
                <Progress value={Math.min(100, ((transfer.transferred ?? 0) / transfer.total) * 100)} className="h-1.5" />
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {t('handoff_transfer_bytes', {
                    done: formatBytes(transfer.transferred ?? 0),
                    total: formatBytes(transfer.total),
                  })}
                </span>
              </span>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function planNote(preflight: HandoffPreflight): string {
  if (preflight.returning) return 'handoff_plan_return';
  return preflight.mode === 'update' ? 'handoff_plan_update' : 'handoff_plan_create';
}

export function HandoffDialog({ workspaceId, chatId, onClose }: HandoffDialogProps) {
  const { t } = useTranslation('chat');
  const { t: tc } = useTranslation('common');
  const id = useId();
  const queryClient = useQueryClient();
  const accountId = useUser()?.id ?? null;
  const { spaces, activeSpace, connectSpace, reloadSpaces } = useActiveSpace();
  const { selectSpace } = useSpaceNavigation();
  const owner = useSpaceActionOwner(['handoff', workspaceId, chatId]);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const source = activeSpace.workspaceIds.includes(workspaceId) ? activeSpace : null;
  const targets = useMemo(() => spaces.filter((space) => space.id !== source?.id), [spaces, source?.id]);
  const [targetId, setTargetId] = useState<string | null>(() => targets.find((space) => space.connected)?.id ?? null);
  const target = targets.find((space) => space.id === targetId) ?? null;
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [archiveSource, setArchiveSource] = useState(true);
  const [stage, setStage] = useState<Stage>({ kind: 'choose' });
  const handoffId = useRef<string | null>(null);

  useEffect(() => getElectronAPI().onHandoffProgress((progress) => {
    if (progress.handoffId !== handoffId.current || !mounted.current) return;
    setStage((current) => current.kind === 'running' ? { kind: 'running', progress } : current);
  }), []);

  const canPreflight = Boolean(accountId && source?.connected && source.runtimeUrl && target?.connected && target.runtimeUrl);
  const preflight = useQuery<HandoffPreflight>({
    queryKey: ['handoff-preflight', accountId, source?.id, source?.runtimeUrl, source?.generation,
      target?.id, target?.runtimeUrl, target?.generation, workspaceId],
    enabled: canPreflight && stage.kind === 'choose',
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryFn: () => getElectronAPI().handoffPreflight({
      accountId: accountId!,
      source: { spaceId: source!.id, runtimeUrl: source!.runtimeUrl!, generation: source!.generation, workspaceId },
      target: { spaceId: target!.id, runtimeUrl: target!.runtimeUrl!, generation: target!.generation },
    }),
  });
  const ready = Boolean(preflight.data && !preflight.isFetching && target);

  const connect = async (space: SpaceSummary) => {
    setConnectingId(space.id);
    setConnectError(null);
    const settled = await settle(async () => {
      await connectSpace(space.id);
      if (mounted.current) setTargetId(space.id);
    });
    if (!settled.ok) {
      const error = settled.error;
      if (mounted.current) setConnectError(handoffErrorMessage(error));
    }
    if (mounted.current) setConnectingId(null);
  };

  const start = async () => {
    if (!ready || !target?.runtimeUrl || !source?.runtimeUrl || !preflight.data) return;
    const lease = owner.tryCapture();
    if (!lease) {
      setStage({ kind: 'failed', message: t('handoff_superseded') });
      return;
    }
    const nextId = newHandoffId();
    handoffId.current = nextId;
    setStage({ kind: 'running', progress: null });
    // Narrowed above; the closure below would widen them again.
    const sourceRuntimeUrl = source.runtimeUrl;
    const targetRuntimeUrl = target.runtimeUrl;
    const settled = await settle(async () => {
      const result = await getElectronAPI().handoffStart({
        handoffId: nextId,
        owner: lease.owner,
        source: { spaceId: source.id, runtimeUrl: sourceRuntimeUrl, generation: source.generation, workspaceId, chatId },
        target: { spaceId: target.id, runtimeUrl: targetRuntimeUrl, generation: target.generation },
        archiveSource,
      });
      if (result.archivedSource) desktopStreamManager.clearChat({ workspaceId, runtimeUrl: sourceRuntimeUrl, chatId });
      void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() });
      await reloadSpaces();
      const shown = result.warnings.slice(0, MAX_TOAST_WARNINGS);
      const details = [
        ...(result.backups.length ? [t('handoff_backups', { location: result.backups.join(', ') })] : []),
        ...shown,
        ...(result.warnings.length > shown.length
          ? [t('handoff_more_warnings', { count: result.warnings.length - shown.length })]
          : []),
      ];
      notify.success(t('handoff_done', { space: target.name }), details.length ? { description: details.join(' ') } : undefined);
      if (result.warnings.length) console.warn('[handoff] completed with warnings', result.warnings);
      onClose();
      await selectSpace(result.targetSpaceId, undefined, { href: `/workspace/${result.workspaceId}/chat/${result.chatId}` });
    });
    if (!settled.ok) {
      const error = settled.error;
      if (mounted.current) setStage({ kind: 'failed', message: handoffErrorMessage(error) });
    }
    handoffId.current = null;
  };

  const running = stage.kind === 'running';
  const cancellable = running && (stage.progress?.cancellable ?? true);
  const targetName = target?.name ?? '';

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !running) onClose(); }}>
      {/* One column no wider than the panel: an unbreakable Space name must
          truncate, not stretch the grid past the dialog's edge. */}
      <DialogContent className="max-w-md grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>{t('handoff_title')}</DialogTitle>
          <DialogDescription>{t('handoff_description')}</DialogDescription>
        </DialogHeader>

        {stage.kind === 'running' ? (
          <PhaseList progress={stage.progress} targetName={targetName} />
        ) : stage.kind === 'failed' ? (
          <FieldError role="alert">{stage.message}</FieldError>
        ) : !source ? (
          <p className="text-sm text-muted-foreground">{t('handoff_switch_space')}</p>
        ) : targets.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('handoff_no_targets')}</p>
        ) : (
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel id={`${id}-targets`}>{t('handoff_target_label')}</FieldLabel>
              <div role="radiogroup" aria-labelledby={`${id}-targets`} className="flex flex-col gap-2">
                {targets.map((space) => (
                  <SpaceOption
                    key={space.id}
                    space={space}
                    selected={space.id === targetId}
                    connecting={connectingId === space.id}
                    onSelect={() => setTargetId(space.id)}
                    onConnect={() => void connect(space)}
                  />
                ))}
              </div>
              {connectError && <FieldError role="alert">{connectError}</FieldError>}
            </Field>
            {target?.connected && (
              preflight.error ? (
                <FieldError role="alert">{handoffErrorMessage(preflight.error)}</FieldError>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {preflight.data && !preflight.isFetching
                    ? t(planNote(preflight.data), { space: target.name, project: preflight.data.projectName })
                    : t('handoff_checking')}
                </p>
              )
            )}
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={archiveSource} onCheckedChange={(value) => setArchiveSource(value === true)} />
              {t('handoff_archive_source')}
            </label>
          </FieldGroup>
        )}

        <DialogFooter>
          {running ? (
            <Button
              type="button"
              variant="ghost"
              disabled={!cancellable}
              onClick={() => { if (handoffId.current) void getElectronAPI().handoffCancel(handoffId.current); }}
            >
              {t('handoff_stop')}
            </Button>
          ) : (
            <Button type="button" variant="ghost" onClick={onClose}>{tc('cancel')}</Button>
          )}
          {stage.kind === 'failed' ? (
            <Button type="button" onClick={() => setStage({ kind: 'choose' })}>{t('handoff_retry')}</Button>
          ) : (
            <Button type="button" disabled={!ready || running} onClick={() => void start()}>
              {running ? <LoaderCircleIcon size="1em" className="animate-spin" /> : <ArrowRightIcon size="1em" />}
              {t('handoff_submit')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
