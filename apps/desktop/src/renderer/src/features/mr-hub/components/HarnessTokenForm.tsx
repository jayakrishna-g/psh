import { useEffect, useRef, useState } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Field, FieldDescription, FieldLabel } from '@/ui/form-field';
import { Alert, AlertDescription } from '@/ui/alert';
import { AlertCircle } from 'lucide-react';
import { saveHarnessToken } from '../api';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { resetSpaceIntegrationCache } from '@/lib/space-integration-cache';

interface HarnessTokenFormProps {
  runtimeUrl: string | null;
  disabled?: boolean;
  canSubmit?: () => boolean;
  label?: string;
  description?: string;
  submitLabel?: string;
  pendingLabel?: string;
  onSuccess: () => void;
}

export function HarnessTokenForm(props: HarnessTokenFormProps) {
  const { activeSpace } = useActiveSpace();
  const accountId = useUser()?.id;
  const owner = useSpaceActionOwner(['harness-token-form'], activeSpace.runtimeUrl === props.runtimeUrl);
  if (!accountId) return null;
  return <OwnedHarnessTokenForm key={`${owner.key}:${owner.enabled}:${props.runtimeUrl}`}
    {...props} owner={owner} accountId={accountId} spaceId={activeSpace.id} />;
}

function OwnedHarnessTokenForm({
  owner, accountId, spaceId, disabled = false, canSubmit,
  label = 'Harness API token', description,
  submitLabel = 'Connect',
  pendingLabel = 'Validating…',
  onSuccess,
}: HarnessTokenFormProps & {
  owner: ReturnType<typeof useSpaceActionOwner>;
  accountId: string;
  spaceId: string;
}) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const secretForRequest = useRef<string | null>(null);
  useEffect(() => () => { secretForRequest.current = null; }, []);
  const mutationKey = ['space-settings-save', accountId, spaceId, 'harness'] as const;
  const pending = useIsMutating({ mutationKey, exact: true }) > 0;
  const readOnly = disabled || !owner.enabled;

  const mutation = useMutation({
    mutationKey,
    gcTime: 0,
    mutationFn: ({ lease }: { lease: NonNullable<ReturnType<typeof owner.tryCapture>> }) => {
      const value = secretForRequest.current;
      secretForRequest.current = null;
      if (!value || !lease.isCurrent()) throw new Error('The Harness token target changed.');
      return saveHarnessToken(lease.owner.runtimeUrl, value);
    },
    onSuccess: (_saved, { lease }) => {
      const current = lease.isCurrent();
      void resetSpaceIntegrationCache(queryClient, { accountId, spaceId, service: 'harness' });
      if (!current) return;
      setToken('');
      setError(null);
      onSuccess();
    },
    onError: (err, { lease }) => {
      if (lease.isCurrent()) setError(err instanceof Error ? err.message : 'Failed to save token');
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!token.trim() || readOnly || queryClient.isMutating({ mutationKey, exact: true }) > 0 || canSubmit?.() === false) return;
        const lease = owner.tryCapture();
        if (!lease) return;
        secretForRequest.current = token.trim();
        mutation.mutate({ lease });
      }}
      className="flex flex-col gap-3"
    >
      <Field>
        <FieldLabel htmlFor="harness-token">{label}</FieldLabel>
        <Input
          id="harness-token"
          type="password"
          disabled={readOnly || pending}
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder={label}
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-xs"
        />
        {description && <FieldDescription>{description}</FieldDescription>}
      </Field>
      {error ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <Button type="submit" disabled={!token.trim() || readOnly || pending} className="w-full">
        {pending ? pendingLabel : submitLabel}
      </Button>
    </form>
  );
}
