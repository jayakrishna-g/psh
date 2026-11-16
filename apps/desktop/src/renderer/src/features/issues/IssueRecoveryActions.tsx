import { useEffect, useRef, useState } from 'react';
import { Copy, LogOut, RefreshCw, RotateCcw, Wrench } from 'lucide-react';
import type { AppIssue, AppIssueAction, AppIssueActionId } from '@shared/app-issues';
import { getElectronAPI } from '@/lib/rpc';
import { Button } from '@/ui/button';
import { useConfirmDialog, type ConfirmOptions } from '@/ui/confirm-dialog';
import { notificationCopy } from '@/features/notifications/notification-copy';
import { dismissIssue } from './issue-store';
import { settle } from '@/lib/settle';

const icons = {
  'runtime.restart': RefreshCw, 'runtime.repair': Wrench, 'runtime.rebuildDatabase': RotateCcw,
  'diagnostics.copy': Copy, 'auth.copyUrl': Copy, 'auth.retry': RefreshCw,
  'auth.forceLogout': LogOut, 'app.reset': RotateCcw, 'issue.dismiss': null,
};

/** Shared by inline machine recovery and pre-login/app-wide blockers. */
export function IssueRecoveryActions({ issue, layer = 'default' }: { issue: AppIssue; layer?: ConfirmOptions['layer'] }) {
  const [busyAction, setBusyAction] = useState<AppIssueActionId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const generation = useRef(0);
  const { confirm, confirmDialog } = useConfirmDialog();
  useEffect(() => () => { generation.current += 1; }, []);
  const actions: AppIssueAction[] = issue.actions.length ? issue.actions
    : [{ id: 'issue.dismiss', label: notificationCopy.common.dismiss }];

  const runAction = async (action: AppIssueAction) => {
    if (pending.current) return;
    pending.current = true;
    const attempt = generation.current;
    const isCurrent = () => generation.current === attempt;
    setError(null);
    setBusyAction(action.id);
    const settled = await settle(async () => {
      let payload = action.payload;
      if (action.id === 'runtime.rebuildDatabase') {
        const confirmed = await confirm({
          title: notificationCopy.runtime.rebuildConfirmTitle,
          description: notificationCopy.runtime.rebuildConfirmMessage,
          confirmLabel: notificationCopy.runtime.rebuildConfirmLabel,
          cancelLabel: notificationCopy.runtime.rebuildCancelLabel,
          variant: 'destructive', layer,
        });
        if (!confirmed || !isCurrent()) return;
        payload = { ...payload, confirmed: true };
      }
      const result = await getElectronAPI().runIssueAction({ id: action.id, issueId: issue.id, payload });
      if (!isCurrent()) return;
      if (!result.ok) setError(result.error);
      else if (result.dismissIssue) await dismissIssue(issue.id);
    });
    if (!settled.ok) {
      const failure = settled.error;
      if (isCurrent()) setError(failure instanceof Error ? failure.message : notificationCopy.common.operationFailed);
    }
    pending.current = false;
    if (isCurrent()) setBusyAction(null);
  };

  return <div className="flex min-w-0 flex-col gap-2">
    <div className="flex flex-wrap gap-2">
      {actions.map(action => {
        const Icon = icons[action.id];
        return <Button key={action.id} size="sm" variant={action.id === 'issue.dismiss' ? 'ghost' : 'outline'}
          disabled={busyAction !== null} onClick={() => void runAction(action)}>
          {Icon && <Icon aria-hidden data-icon="inline-start" />}
          {busyAction === action.id ? notificationCopy.common.working : action.label}
        </Button>;
      })}
    </div>
    {error && <p role="alert" className="wrap-break-word text-sm text-destructive">{error}</p>}
    {confirmDialog}
  </div>;
}
