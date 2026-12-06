import type { ClientViewState } from 'cairnly-runtime-bindings/protocol';
import { postMessage, useGatewayReachable, useHostState } from '@/providers/host-state-provider';

const selectCloudAccount = (s: ClientViewState) => s.cloudAccount;
const selectCloudAvailable = (s: ClientViewState) => s.cloudAvailable;

/** The connected Cairnly Cloud account, or null when not connected. */
export const useCloudAccount = () => useHostState(selectCloudAccount);

/** Whether this build can connect to Cairnly Cloud at all. */
export const useCloudAvailable = () => useHostState(selectCloudAvailable);

/**
 * Gateway reachability as it matters to the app: the gateway is a Cairnly Cloud
 * service, so while no cloud account is connected an unreachable gateway
 * blocks nothing (local providers and BYO keys never use it).
 */
export function useCloudGatewayReachable(): boolean {
  const gatewayReachable = useGatewayReachable();
  const cloudAccount = useCloudAccount();
  return gatewayReachable || !cloudAccount;
}

/** Ask main to start the Cairnly Cloud browser sign-in. */
export function connectCairnlyCloud(): void {
  postMessage({ type: 'login' });
}
