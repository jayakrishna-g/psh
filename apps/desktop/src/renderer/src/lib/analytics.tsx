import React from 'react';
import posthog, { type PostHog } from 'posthog-js';
import { PostHogProvider, usePostHog } from 'posthog-js/react';
import { posthogClientConfig } from '@/lib/desktop-telemetry';

// Set at build time: VITE_POSTHOG_PROJECT_TOKEN (no token: analytics off, no
// requests) and VITE_POSTHOG_HOST (default PostHog Cloud US).
const config = posthogClientConfig(import.meta.env);

export const analyticsEnabled = config !== undefined;

/**
 * Wraps the app in PostHog when a project token was built in. Without one the
 * client is never initialised, so it makes no requests.
 */
export function AnalyticsProvider({
  children,
  onLoaded,
}: {
  children: React.ReactNode;
  onLoaded: (client: PostHog) => void;
}): React.ReactElement {
  if (!config) return <>{children}</>;
  return (
    <PostHogProvider
      apiKey={config.apiKey}
      options={{
        api_host: config.apiHost,
        disable_compression: true,
        disable_external_dependency_loading: true,
        autocapture: false,
        rageclick: false,
        capture_dead_clicks: false,
        capture_pageview: false,
        capture_pageleave: false,
        capture_performance: false,
        disable_session_recording: true,
        loaded: onLoaded,
      }}
    >
      {children}
    </PostHogProvider>
  );
}

/** The PostHog client, or `undefined` when analytics is off. */
export function useAnalytics(): PostHog | undefined {
  const client = usePostHog();
  return analyticsEnabled ? client : undefined;
}

/** Capture outside React; a no-op when analytics is off. */
export function captureAnalytics(event: string, properties: Record<string, unknown>): void {
  if (!analyticsEnabled) return;
  posthog.capture(event, properties);
}
