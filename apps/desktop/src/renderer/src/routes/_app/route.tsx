import React, { Suspense } from 'react';
import { createFileRoute } from '@tanstack/react-router';
import { ChatProvider } from '@/providers/chat-provider';
import { AppShellSkeleton, AppErrorState } from '@/ui/skeletons';
import AppLayout from './-layout';
import { SpaceNavigationProvider } from '@/features/spaces/SpaceNavigationProvider';
import { HandoffProvider } from '@/features/handoff/HandoffProvider';

export const Route = createFileRoute('/_app')({
  component: function AppRoute() {
    return (
      <SpaceNavigationProvider>
        <ChatProvider>
          <HandoffProvider>
            <Suspense fallback={<AppShellSkeleton />}>
              <AppLayout />
            </Suspense>
          </HandoffProvider>
        </ChatProvider>
      </SpaceNavigationProvider>
    );
  },
  errorComponent: ({ error, reset }) => <AppErrorState error={error} onRetry={reset} />,
});
