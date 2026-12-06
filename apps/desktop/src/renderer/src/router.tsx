/**
 * TanStack Router — file-based routes with memory history for Electron.
 *
 * Route tree is auto-generated from src/renderer/src/routes/ by @tanstack/router-plugin.
 * Memory history is used because Electron has no URL bar.
 */

import { createRouter, createMemoryHistory } from '@tanstack/react-router';
import { routeTree } from './routeTree.gen';
import { PendingSpinner, ErrorFallback } from '@/routes/-_shared';
import { getElectronAPI } from '@/lib/rpc';
import { subscribeNavigate } from '@/providers/host-state-provider';

const initialRoute = getElectronAPI().initialRoute ?? '/workspace';
const memoryHistory = createMemoryHistory({ initialEntries: [initialRoute] });

export const router = createRouter({
  routeTree,
  history: memoryHistory,
  trailingSlash: 'never',
  defaultPendingComponent: PendingSpinner,
  defaultErrorComponent: ({ error, reset }) => <ErrorFallback error={error} reset={reset} />,
});

// Main-process-driven navigation: when the orchestrator (or any other main
// service) decides the renderer should be on a different route — auth
// cleared, runtime gone, etc. — it pushes a `navigate` HostToUiMessage. The
// renderer just executes the command. Routing logic stays in one place.
subscribeNavigate((to, reason) => {
  // A command may carry a query too, such as Settings opened at a section.
  const target = new URL(to, 'cairnly://app');
  const here = target.search ? router.state.location.href : router.state.location.pathname;
  if (here === to) return;
  console.debug(`[router] main-process navigate -> ${to}${reason ? ` (${reason})` : ''}`);
  void router.navigate(target.search
    ? { to: target.pathname, search: Object.fromEntries(target.searchParams) }
    : { to });
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
