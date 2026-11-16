import { useFeatureFlagEnabled } from 'posthog-js/react';

export const DESKTOP_CHAT_MODE_FEATURE_FLAG = 'desktop-chat-mode';

export function useChatModeEnabled(): boolean {
  return useFeatureFlagEnabled(DESKTOP_CHAT_MODE_FEATURE_FLAG) === true;
}
