import type { ManagedToolName } from './inventory.js';
import { currentToolchainTargetString, splitToolchainTarget } from './targets.js';

export function stripComponentsForManagedTool(
  name: ManagedToolName,
  target: string = currentToolchainTargetString(),
): number {
  if (name === 'uv') {
    return splitToolchainTarget(target).platform === 'win32' ? 0 : 1;
  }
  if (name === 'python') return 0;
  if (name === 'node' || name === 'git') return 1;
  return 0;
}
