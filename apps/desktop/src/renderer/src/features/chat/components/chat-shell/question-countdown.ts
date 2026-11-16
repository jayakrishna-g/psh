/** Format the Runtime's absolute question deadline, so remounting a card cannot reset it. */
export function formatQuestionCountdown(deadlineSeconds: number | undefined, nowMilliseconds: number): string | null {
  if (deadlineSeconds === undefined || !Number.isFinite(deadlineSeconds)) return null;
  const remaining = Math.max(0, Math.ceil(deadlineSeconds - nowMilliseconds / 1000));
  const minutes = Math.floor(remaining / 60);
  const seconds = String(remaining % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}
