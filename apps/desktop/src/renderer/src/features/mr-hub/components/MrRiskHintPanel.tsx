import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Loader2, ShieldAlert } from 'lucide-react';
import { Button } from '@/ui/button';
import { useActiveSpaceRuntimeUrl } from '@/providers/space-provider';
import { fetchMrRiskHint } from '../api';
import { dispatchMrLauncherAction } from '../lib/mr-launcher-events';
import type { MergeRequestSummary } from '../types';

interface MrRiskHintPanelProps {
  mr: MergeRequestSummary;
}

export function MrRiskHintPanel({ mr }: MrRiskHintPanelProps) {
  const runtimeUrl = useActiveSpaceRuntimeUrl();
  const query = useQuery({
    queryKey: ['mr-hub', 'risk-hint', runtimeUrl, mr.project_id, mr.iid],
    queryFn: () =>
      runtimeUrl
        ? fetchMrRiskHint(runtimeUrl, mr.project_id, mr.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl,
    staleTime: 60_000,
  });

  if (query.isPending || query.isError) return null;
  if (!query.data?.risky || query.data.signals.length === 0) return null;

  return (
    <div className="mx-4 mt-1 shrink-0 rounded-md border border-warning/40 bg-warning/10 px-3 py-2">
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-warning">
            May need human review before merge
          </p>
          <ul className="mt-1 space-y-0.5 text-xs text-warning/90">
            {query.data.signals.map((signal) => (
              <li key={signal}>• {signal}</li>
            ))}
          </ul>
        </div>
        <Button
          size="sm"
          variant="outline"
          className="h-7 shrink-0 gap-1 border-warning/40 text-xs"
          onClick={() => dispatchMrLauncherAction('risk-check')}
        >
          {query.isFetching ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <ShieldAlert className="h-3 w-3" />
          )}
          Agent check
        </Button>
      </div>
    </div>
  );
}
