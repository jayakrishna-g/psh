/**
 * The app's floating surfaces wear T3 Code's glass utilities (globals.css,
 * copied from apps/web/src/index.css), so Settings → Appearance → Glass
 * opacity reaches every one of them as it does in T3 Code.
 *
 * Menus, selects, popovers, hover cards and pickers: T3's menu popup,
 * `dropdown-glass` with its radius and drop shadow. Plain Tailwind classes, so
 * a panel that needs its own padding, radius or shadow can override them.
 */
export const MENU_SURFACE_CLASS =
  'dropdown-glass rounded-lg text-popover-foreground shadow-[0_16px_40px_-18px_rgb(0_0_0/55%)] dark:shadow-[0_18px_44px_-18px_rgb(0_0_0/80%)]';

/** A hairline for edges drawn by hand around glass. */
export const GLASS_EDGE_CLASS = 'border-(--glass-edge)';

/** Panels that float over the work area (the chat's bottom sheet): T3's `surface-glass`. */
export const GLASS_PANEL_FILL_CLASS = 'surface-glass';
export const GLASS_PANEL_CLASS = `border ${GLASS_EDGE_CLASS} ${GLASS_PANEL_FILL_CLASS}`;

/** Tooltips and floating chips: T3's tooltip, `dropdown-glass` with a soft drop. */
export const GLASS_CHIP_CLASS = 'dropdown-glass shadow-xl shadow-black/25';

/** Dialogs, the command palette, sheets and drawers: T3's dialog popup. */
export const MODAL_SURFACE_CLASS = 'dialog-glass border';

/** What sits behind a dialog: T3's `dialog-backdrop`, the page dimmed and softly blurred. */
export const GLASS_OVERLAY_CLASS = 'dialog-backdrop';

/** Section headings inside a menu: small and quiet, so the items lead (T3's group label). */
export const MENU_LABEL_CLASS = 'px-2 py-1.5 text-xs font-medium text-muted-foreground';

/** T3's menu separator: a hairline inset from the panel's edges. */
export const MENU_SEPARATOR_CLASS = 'mx-2 my-1 h-px bg-border';

/** Keyboard hints trail the item label in the muted tone. */
export const MENU_SHORTCUT_CLASS = 'ms-auto ps-4 font-sans text-xs font-medium tracking-widest text-secondary-label';
