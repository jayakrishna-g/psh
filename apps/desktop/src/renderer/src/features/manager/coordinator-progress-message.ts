/** Durable identity is independent of prompt wording and survives history reloads. */
export function isCoordinatorProgressMessage(message: {
  role: string; content?: string; metadata?: Record<string, unknown>;
}): boolean {
  const submissionId = message.metadata?.submission_id;
  return message.role === 'user' && (message.metadata?.manager_observation_only === true
    || (typeof submissionId === 'string' && submissionId.startsWith('sub_manager_check_')));
}
