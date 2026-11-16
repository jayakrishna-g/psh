/** Git's refusal protects local edits; other checkout failures still need error treatment. */
export function describeCheckoutFailure(error: unknown, blockedMessage: string) {
  const message = error instanceof Error ? error.message : String(error);
  const wouldOverwriteLocalChanges = /(?:Your local changes to the following files|The following untracked working tree files) would be overwritten by (?:checkout|switch)\b/i.test(message);
  return wouldOverwriteLocalChanges
    ? { tone: 'info' as const, message: blockedMessage }
    : { tone: 'danger' as const, message };
}
