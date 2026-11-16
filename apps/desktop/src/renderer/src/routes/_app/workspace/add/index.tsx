import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { PageHeader } from '@/ui/page-header';
import { cn } from '@/lib/utils';
import {
  AddProjectSteps,
  useAddProjectStepCopy,
  useEffectiveAddStep,
  type WorkspaceAddStep,
} from '@/features/workspace/components/AddProjectSteps';

export const Route = createFileRoute('/_app/workspace/add/')({
  validateSearch: (search: Record<string, unknown>): { step?: 'exploration' | 'gitlab' } => ({
    step: search.step === 'exploration' || search.step === 'gitlab' ? search.step : undefined,
  }),
  component: WorkspaceAddRoute,
});

/** The page form of the Add project dialog, kept for links and restored Space views. */
function WorkspaceAddRoute() {
  const nav = useNavigate();
  const search = Route.useSearch();
  const step = useEffectiveAddStep(search.step ?? 'workspace');
  const copy = useAddProjectStepCopy(step);
  const setStep = (next: WorkspaceAddStep) => void nav({ to: '/workspace/add', search: { step: next === 'workspace' ? undefined : next } });

  const goBack = () => {
    if (step !== 'workspace') {
      setStep('workspace');
      return;
    }
    nav({ to: '/workspace' });
  };

  return (
    <div className="flex h-full flex-col bg-background">
      <PageHeader title={copy.title} onBack={goBack} />

      <div
        className={cn(
          'flex-1 px-6',
          step === 'gitlab'
            ? 'min-h-0 overflow-hidden'
            : 'overflow-y-auto',
        )}
      >
        <div
          className={cn(
            'mx-auto flex flex-col gap-4',
            step === 'gitlab'
              ? 'h-full max-w-(--breakpoint-2xl) py-5'
              : 'max-w-3xl pt-7',
          )}
        >
          <div className="flex max-w-2xl flex-col gap-1.5">
            <h1 className="text-lg font-medium leading-tight">{copy.heading}</h1>
            <p className="text-sm leading-5 text-muted-foreground">{copy.description}</p>
          </div>

          <AddProjectSteps
            step={step}
            onStepChange={setStep}
            onOpenLocal={() => void nav({ to: '/workspace/add/local' })}
            onOpenRemote={(spaceId) => void nav({ to: '/workspace/add/ssh', search: { spaceId } })}
            onCreated={(workspaceId) => void nav({ to: '/workspace/$workspaceId/chat/new', params: { workspaceId } })}
          />
        </div>
      </div>
    </div>
  );
}
