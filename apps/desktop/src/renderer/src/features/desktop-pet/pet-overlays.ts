/**
 * Whether a dialog or menu is on screen. The Pet keeps a panel it has opened
 * mounted but hidden (RetainedPanel), so a hidden one does not count.
 */
export function hasShownOverlay(root: ParentNode): boolean {
  return Array.from(root.querySelectorAll('[role="dialog"], [role="menu"]'))
    .some((element) => !element.closest('[hidden]'));
}
