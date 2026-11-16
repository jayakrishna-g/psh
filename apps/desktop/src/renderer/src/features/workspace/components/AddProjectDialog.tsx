import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ui/dialog';
import { cn } from '@/lib/utils';
import { useActiveSpace } from '@/providers/space-provider';
import { useAddProjectDialog, type AddProjectDialogStep } from '../add-project-dialog-store';
import {
  AddProjectSteps,
  useAddProjectStepCopy,
  useEffectiveAddStep,
  type WorkspaceAddStep,
} from './AddProjectSteps';
import { LocalWorkspaceSetup } from './LocalWorkspaceSetup';
import { SSHWorkspaceSetup } from './SSHWorkspaceSetup';

/** Each step's footprint: the choices stay compact, browsers get room. */
const STEP_SIZE: Record<AddProjectDialogStep, string> = {
  workspace: 'max-w-2xl',
  exploration: 'max-w-2xl',
  gitlab: 'h-[min(88dvh,820px)] max-w-5xl',
  local: 'max-w-xl',
  ssh: 'h-[min(88dvh,760px)] max-w-5xl',
};

function isChooserStep(step: AddProjectDialogStep): step is WorkspaceAddStep {
  return step === 'workspace' || step === 'exploration' || step === 'gitlab';
}

/**
 * Adding a project, as a dialog over whatever is on screen. Mounted once in
 * the app layout; every entry point opens it through the dialog store.
 */
export function AddProjectDialog() {
  const { t } = useTranslation('workspace');
  const { t: tc } = useTranslation('common');
  const navigate = useNavigate();
  const { activeSpace } = useActiveSpace();
  const open = useAddProjectDialog((state) => state.open);
  const requestedStep = useAddProjectDialog((state) => state.step);
  const spaceId = useAddProjectDialog((state) => state.spaceId);
  const setStep = useAddProjectDialog((state) => state.setStep);
  const close = useAddProjectDialog((state) => state.close);
  const [busy, setBusy] = useState(false);
  // Finishing opens the new project; focus belongs to it, not the opener.
  const continued = useRef(false);

  const chooserStep = useEffectiveAddStep(isChooserStep(requestedStep) ? requestedStep : 'workspace');
  const step: AddProjectDialogStep = isChooserStep(requestedStep) ? chooserStep : requestedStep;
  const copy = useAddProjectStepCopy(chooserStep);

  useEffect(() => {
    if (open) continued.current = false;
    setBusy(false);
  }, [open, step]);

  // A flow belongs to the Space it started on; a switch starts over.
  const lastSpaceId = useRef(activeSpace.id);
  useEffect(() => {
    if (lastSpaceId.current === activeSpace.id) return;
    lastSpaceId.current = activeSpace.id;
    if (!busy) setStep('workspace', null);
  }, [activeSpace.id, busy, setStep]);

  const finish = useCallback((workspaceId: string) => {
    continued.current = true;
    close();
    void navigate({ to: '/workspace/$workspaceId/chat/new', params: { workspaceId } });
  }, [close, navigate]);
  const backToChooser = useCallback(() => setStep('workspace'), [setStep]);

  const title = step === 'local'
    ? t('add_local_workspace')
    : step === 'ssh'
      ? t('add_ssh_workspace')
      : copy.title;
  const description = isChooserStep(step) ? copy.description : step === 'local' ? t('local_desc') : null;
  // Forms keep what was entered until Cancel or Escape; a stray click outside
  // a chooser simply closes it.
  const holdsInput = step === 'local' || step === 'ssh';

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) close(); }}>
      <DialogContent
        className={cn(
          'flex w-[calc(100vw-2rem)] max-h-[calc(100dvh-3rem)] flex-col gap-0 overflow-hidden p-0',
          STEP_SIZE[step],
        )}
        {...(description ? {} : { 'aria-describedby': undefined })}
        onPointerDownOutside={(event) => { if (holdsInput || busy) event.preventDefault(); }}
        onEscapeKeyDown={(event) => { if (busy) event.preventDefault(); }}
        onCloseAutoFocus={(event) => { if (continued.current) event.preventDefault(); }}
        data-add-project-dialog={step}
      >
        <DialogHeader className="shrink-0 flex-row items-start gap-2 space-y-0 p-5 pr-12">
          {(step === 'exploration' || step === 'gitlab' || step === 'local') && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="-my-0.5 -ml-1.5 size-7 shrink-0"
              aria-label={tc('back')}
              title={tc('back')}
              onClick={backToChooser}
            >
              <ArrowLeft aria-hidden />
            </Button>
          )}
          <div className="flex min-w-0 flex-col gap-1.5">
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </div>
        </DialogHeader>

        {isChooserStep(step) ? (
          <div
            className={cn(
              'flex min-h-0 flex-1 flex-col gap-4 px-5 pb-5',
              step !== 'gitlab' && 'overflow-y-auto',
            )}
          >
            <AddProjectSteps
              step={step}
              onStepChange={(next) => setStep(next)}
              onOpenLocal={() => setStep('local')}
              onOpenRemote={(remoteSpaceId) => setStep('ssh', remoteSpaceId)}
              onCreated={finish}
            />
          </div>
        ) : step === 'local' ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <LocalWorkspaceSetup
              embedded
              onBack={backToChooser}
              onCancel={close}
              onBusyChange={setBusy}
              onComplete={finish}
            />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <SSHWorkspaceSetup
              embedded
              spaceId={spaceId ?? undefined}
              onBack={backToChooser}
              onCancel={close}
              onBusyChange={setBusy}
              onComplete={finish}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
