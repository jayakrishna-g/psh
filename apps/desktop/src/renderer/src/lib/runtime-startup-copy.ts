// Only known runtime phases become localized UI copy. Unknown/new phases use
// the caller's generic startup message; diagnostic strings are not UI text.
const STARTUP_DESCRIPTION_KEYS = {
  waiting_for_operation: 'startup_activity_waiting_for_operation',
  waiting_for_process: 'startup_activity_waiting_for_process',
  initializing: 'startup_activity_initializing',
  migrating: 'startup_activity_migrating',
  opening_storage: 'startup_activity_opening_storage',
  recovering_scratchpad: 'startup_activity_recovering_scratchpad',
  recovering_prompts: 'startup_activity_recovering_prompts',
  initializing_services: 'startup_activity_initializing_services',
  waiting_for_health: 'startup_activity_waiting_for_health',
  waiting_for_ready: 'startup_activity_waiting_for_ready',
} as const;

export function runtimeStartupDescriptionKey(phase: string | undefined): string | null {
  return phase && Object.prototype.hasOwnProperty.call(STARTUP_DESCRIPTION_KEYS, phase)
    ? STARTUP_DESCRIPTION_KEYS[phase as keyof typeof STARTUP_DESCRIPTION_KEYS]
    : null;
}
