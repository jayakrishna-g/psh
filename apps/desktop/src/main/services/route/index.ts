/**
 * Route service — single source of truth for renderer routing decisions.
 *
 * Routing in this app is main-process-driven:
 *   • At startup, the renderer reads `initialRoute` synchronously from preload
 *     (which delegates to {@link RouteService.getInitialRoute}) and boots the
 *     router into the right entry.
 *   • After mount, when state changes (auth cleared, runtime errors, etc.),
 *     the orchestrator calls {@link RouteService.navigateTo} to push a
 *     `navigate` HostToUiMessage. The renderer applies it via the router.
 *
 * Centralising this here keeps OnboardingService focused on onboarding state
 * and gives the orchestrator one method to call instead of re-implementing
 * routing logic in component-level effects.
 */

import type Store from 'electron-store';
import type { DesktopStoreSchema } from '../../config/store.js';
import type { Orchestrator } from '../../workspaces/orchestrator.js';

type RouteServiceDeps = {
  store: Store<DesktopStoreSchema>;
  isOnboardingComplete: () => boolean;
};

export class RouteService {
  private orchestrator: Orchestrator | null = null;
  private nextInitialRoute: string | null = null;

  constructor(private readonly deps: RouteServiceDeps) {}

  /**
   * Connect the orchestrator after construction. Done lazily because the
   * orchestrator and route service are wired into the same dependency
   * graph and we want to avoid construction-order coupling.
   */
  attachOrchestrator(orchestrator: Orchestrator): void {
    this.orchestrator = orchestrator;
  }

  /**
   * Decide the entry route based on durable store state. Called synchronously
   * from preload before React mounts so the router boots into the right place.
   */
  getInitialRoute(): string {
    const requestedRoute = this.nextInitialRoute;
    this.nextInitialRoute = null;
    if (!this.deps.isOnboardingComplete()) return '/onboarding';
    // Cairnly Cloud sign-in is optional, so it never decides the entry route.
    return requestedRoute ?? '/workspace';
  }

  /** Queue a one-shot route for the next renderer window created by Electron. */
  setNextInitialRoute(to: string): void {
    this.nextInitialRoute = to;
  }

  /**
   * Push a navigation command to the renderer.
   *
   * @param to - target path (e.g. `/settings`, `/workspace`)
   * @param reason - optional debug tag, surfaced in logs
   */
  navigateTo(to: string, reason?: string): void {
    if (!this.orchestrator) return;
    this.orchestrator.postNavigate(to, reason);
  }
}
