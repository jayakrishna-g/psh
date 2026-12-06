import React, { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDownIcon, MapIcon, PencilLineIcon, ShieldCheckIcon, ShieldOffIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { cn } from '@/lib/utils';
import { ComposerBanner } from '../composer-banner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { usePlanActions } from '@/features/chat/hooks/use-plan-actions';
import { useExecutionHarnesses } from '@/features/chat/hooks/use-execution-harnesses';
import { resolveValidLlmId, useStoreLlms } from '@/features/chat/hooks/use-llm-registry';
import { defaultPlanHarness } from '@/features/chat/plan-review-state';
import { HarnessPicker } from '@/features/chat/components/harness-picker';
import { useExperimentalFeature, useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { showPaneTool } from '@/chat-dock/dock-actions';
import type { PlanAcceptMode } from 'cairnly-runtime-bindings/api';

type PlanComposerPillProps = {
  workspaceId: string;
  chatId: string;
  /** Conversation pane id — used by the "View plan" button to focus the
   * plan panel in the right dock if it isn't open. */
  paneId?: string;
  /** If true, the accessory is suppressed (e.g. an approval is pending). */
  hidden?: boolean;
  /** Reports whether the pill is visible so the composer can adapt its hint. */
  onActiveChange?: (active: boolean) => void;
};

/**
 * The plan waiting for review, as a banner in the composer's banner stack.
 * Unlike blocking approval sheets, this surface participates in normal
 * layout so the user can keep typing while a plan waits for review.
 *
 * Lifecycle is fully driven by the runtime: ``write_plan`` /
 * ``edit_plan`` set ``meta.pending_plan_slug`` and emit a
 * ``plan_saved`` event with ``is_active=true``; the ``accept_plan``
 * API endpoint clears ``pending_plan_slug`` and emits a synthetic
 * ``plan_saved`` with ``is_active=false`` so the in-session pill
 * disappears without local guards. Reload picks up the same state
 * from ``pending_plan_slug`` (see ``_resolve_pending_plan_slug`` in
 * ``chats.py``).
 */
export function PlanComposerPill({
  workspaceId,
  chatId,
  paneId,
  hidden,
  onActiveChange,
}: PlanComposerPillProps) {
  const { t } = useTranslation('chat');
  const { latestPlan, isActive, currentHarnessId, currentLlmId, busy, error, acceptPlan } = usePlanActions(
    workspaceId,
    chatId,
  );
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const harnessCatalog = useExecutionHarnesses(runtimeUrl, workspaceId);
  const { llms } = useStoreLlms(runtimeUrl, false, workspaceId);
  const acpAgentsEnabled = useExperimentalFeature('acp_harnesses');
  // The user's pick holds for this plan only; a new plan starts from its writer.
  const [picked, setPicked] = useState<{ planId: string; harnessId: string } | null>(null);

  const [dismissedPlanRevision, setDismissedPlanRevision] = useState<{
    id: string;
    content: string;
  } | null>(null);

  const latestPlanId = latestPlan?.id ?? '';
  const latestPlanContent = latestPlan?.content ?? '';
  const currentPlanWasDismissed =
    dismissedPlanRevision?.id === latestPlanId &&
    dismissedPlanRevision.content === latestPlanContent;

  const writer = latestPlan?.plan?.harnessId;
  const harnessId = picked?.planId === latestPlanId
    ? picked.harnessId
    : defaultPlanHarness(writer, currentHarnessId, harnessCatalog.harnesses);

  const handleAccept = useCallback((mode: PlanAcceptMode) => {
    void acceptPlan(mode, harnessId, resolveValidLlmId(llms, currentLlmId));
  }, [acceptPlan, currentLlmId, harnessId, llms]);

  const handleViewPlan = useCallback(() => {
    if (paneId) showPaneTool(paneId, 'plan');
  }, [paneId]);

  const handleDismiss = useCallback(() => {
    if (!latestPlanId) return;
    setDismissedPlanRevision({
      id: latestPlanId,
      content: latestPlanContent,
    });
  }, [latestPlanContent, latestPlanId]);

  const open = !hidden && Boolean(latestPlan) && isActive && !currentPlanWasDismissed;

  useLayoutEffect(() => {
    onActiveChange?.(open);
  }, [onActiveChange, open]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      handleDismiss();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleDismiss, open]);

  if (!open) return null;

  // One weight and color for the whole row, as the composer's own controls.
  const quiet = 'font-normal text-foreground/70 dark:text-muted-foreground';
  const name = latestPlan?.plan?.name || latestPlan?.plan?.slug || t('plan');

  return (
    <ComposerBanner
      priority="urgent"
      icon={<MapIcon aria-hidden />}
      title={<span className={cn('block truncate', quiet)} title={name}>{name}</span>}
      data-plan-composer-pill=""
      onDismiss={busy ? undefined : handleDismiss}
      dismissLabel={t('dismiss')}
      actions={(
        <>
          {error && <span className="max-w-48 truncate text-destructive" role="alert">{error}</span>}
          {paneId && (
            <Button type="button" variant="ghost" size="micro" className={quiet} onClick={handleViewPlan} disabled={busy}>
              {t('open_plan')}
            </Button>
          )}
          {(acpAgentsEnabled || harnessId !== 'cairnly') && (
            // The composer's own agent picker, at the banner's size.
            <span className="flex items-center" title={t('plan_continue_with')} data-plan-harness>
              <HarnessPicker
                harnesses={harnessCatalog.harnesses}
                value={harnessId}
                locked={busy}
                disabled={!harnessCatalog.canUse}
                onChange={id => setPicked({ planId: latestPlanId, harnessId: id })}
                size="compact"
              />
            </span>
          )}
          {/* Accept & auto is the default; the menu holds the other ways to accept. */}
          <span className="flex items-center">
            <Button
              variant="outline"
              size="micro"
              className={cn('rounded-r-none', quiet)}
              disabled={busy}
              onClick={() => handleAccept('auto')}
            >
              {t('accept_and_auto')}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="micro"
                    className={cn('-ml-px rounded-l-none px-1', quiet)}
                    aria-label={t('accept_options')}
                    disabled={busy}
                  />
                }
              >
                <ChevronDownIcon size="1em" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="top" className="w-80">
                <DropdownMenuGroup>
                <DropdownMenuItem
                  className="items-start py-2"
                  onSelect={() => handleAccept('auto')}
                >
                  <ShieldCheckIcon size="1em" className="mt-0.5" />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span>{t('accept_and_auto')}</span>
                    <span className="text-xs font-normal leading-snug text-muted-foreground">
                      {t('accept_and_auto_description')}
                    </span>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="items-start py-2"
                  onSelect={() => handleAccept('edit')}
                >
                  <PencilLineIcon size="1em" className="mt-0.5" />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span>{t('accept_and_edit')}</span>
                    <span className="text-xs font-normal leading-snug text-muted-foreground">
                      {t('accept_and_edit_description')}
                    </span>
                  </div>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="items-start py-2"
                  onSelect={() => handleAccept('dangerous-edit')}
                >
                  <ShieldOffIcon size="1em" className="mt-0.5" />
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span>{t('accept_and_bypass_permissions')}</span>
                    <span className="text-xs font-normal leading-snug text-muted-foreground">
                      {t('accept_and_bypass_permissions_description')}
                    </span>
                  </div>
                </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </>
      )}
    />
  );
}
