import { createFileRoute, redirect } from '@tanstack/react-router';
import { getElectronAPI } from '@/lib/rpc';
import { ManagerPage } from '@/features/manager/ManagerPage';

export const Route = createFileRoute('/_app/manager/')({
  beforeLoad: async () => {
    if (!(await getElectronAPI().getExperimentalFeatures()).manager_thread) {
      throw redirect({ to: '/settings' });
    }
  },
  component: ManagerPage,
});
