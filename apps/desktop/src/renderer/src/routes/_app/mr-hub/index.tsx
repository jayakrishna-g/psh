import { createFileRoute } from '@tanstack/react-router';
import { MrHubPage } from '@/features/mr-hub/components/MrHubPage';

interface MrHubSearch {
  project?: number;
  iid?: number;
}

export const Route = createFileRoute('/_app/mr-hub/')({
  component: MrHubPage,
  validateSearch: (raw: Record<string, unknown>): MrHubSearch => {
    const out: MrHubSearch = {};
    if (typeof raw.project === 'string' || typeof raw.project === 'number') {
      const n = Number(raw.project);
      if (Number.isFinite(n)) out.project = n;
    }
    if (typeof raw.iid === 'string' || typeof raw.iid === 'number') {
      const n = Number(raw.iid);
      if (Number.isFinite(n)) out.iid = n;
    }
    return out;
  },
});
