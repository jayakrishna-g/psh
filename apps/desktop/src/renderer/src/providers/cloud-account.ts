import type { ClientViewState } from 'psh-runtime-bindings/protocol';
import { postMessage, useGatewayReachable, useHostState } from '@/providers/host-state-provider';

const selectCloudAccount = (s: ClientViewState) => s.cloudAccount;
const selectCloudAvailable = (s: ClientViewState) => s.cloudAvailable;

/** The connected psh Cloud account, or null when not connected. */
export const useCloudAccount = () => useHostState(selectCloudAccount);

/** Whether this build can connect to psh Cloud at all. */
export const useCloudAvailable = () => useHostState(selectCloudAvailable);

/**
 * Gateway reachability as it matters to the app: the gateway is a psh Cloud
 * service, so while no cloud account is connected an unreachable gateway
 * blocks nothing (local providers and BYO keys never use it).
 */
export function useCloudGatewayReachable(): boolean {
  const gatewayReachable = useGatewayReachable();
  const cloudAccount = useCloudAccount();
  return gatewayReachable || !cloudAccount;
}

/** Ask main to start the psh Cloud browser sign-in. */
export function connectPshCloud(): void {
  postMessage({ type: 'login' });
}
