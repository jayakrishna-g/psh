import { useCloudAccount } from '@/providers/cloud-account';

/**
 * Chat mode embeds the hosted Cairnly web client, a Cairnly Cloud service, so it is
 * available exactly while a Cairnly Cloud account is connected.
 */
export function useChatModeEnabled(): boolean {
  return Boolean(useCloudAccount());
}
