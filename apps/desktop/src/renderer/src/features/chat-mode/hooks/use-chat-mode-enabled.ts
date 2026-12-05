import { useCloudAccount } from '@/providers/cloud-account';

/**
 * Chat mode embeds the hosted Zod web client, a Zod Cloud service, so it is
 * available exactly while a Zod Cloud account is connected.
 */
export function useChatModeEnabled(): boolean {
  return Boolean(useCloudAccount());
}
