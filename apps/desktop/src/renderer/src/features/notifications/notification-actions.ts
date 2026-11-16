export type ToastDismiss = (id?: string | number) => unknown;

export function clearAllNotifications(
  dismiss: ToastDismiss,
  toastIds?: Array<string | number>,
  protectedIds: ReadonlySet<string | number> = new Set(),
): void {
  if (!toastIds) {
    dismiss();
    return;
  }

  for (const id of toastIds) {
    if (protectedIds.has(id)) continue;
    dismiss(id);
  }
}

export function hasClearableNotifications(
  toastIds: Array<string | number>,
  protectedIds: ReadonlySet<string | number> = new Set(),
): boolean {
  return toastIds.some((id) => !protectedIds.has(id));
}
