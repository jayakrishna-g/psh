import { useCloudAccount } from '@/providers/cloud-account';

/**
 * Chat mode embeds the hosted psh web client, a psh Cloud service, so it is
 * available exactly while a psh Cloud account is connected.
 */
export function useChatModeEnabled(): boolean {
  return Boolean(useCloudAccount());
}
