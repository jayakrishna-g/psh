export type InitialChatSubmission = { id: string; text: string; attachmentNames?: readonly string[]; claim: () => Promise<boolean> };

/** The destination composer owns model selection, admission and draft recovery. */
export async function deliverInitialChatSubmission(input: {
  text: string;
  claim: () => Promise<boolean>;
  isCurrent: () => boolean;
  getText: () => string;
  getComparisonText?: () => string;
  getFingerprint: () => string;
  submit: (text: string) => Promise<boolean>;
  clear: (fingerprint: string) => void;
}): Promise<'retargeted-before-claim' | 'retargeted-after-claim' | 'claimed-elsewhere' | 'edited' | 'rejected' | 'submitted'> {
  if (!input.isCurrent()) return 'retargeted-before-claim';
  const fingerprint = input.getFingerprint();
  if (!await input.claim()) return 'claimed-elsewhere';
  if (!input.isCurrent()) return 'retargeted-after-claim';
  // Never submit text edited by the user while the model was loading.
  if ((input.getComparisonText ?? input.getText)().trim() !== input.text.trim()) return 'edited';
  // Text alone cannot detect an attachment being removed during the IPC claim.
  if (input.getFingerprint() !== fingerprint) return 'edited';
  if (!await input.submit(input.getText())) return 'rejected';
  if (input.isCurrent()) input.clear(fingerprint);
  return 'submitted';
}
