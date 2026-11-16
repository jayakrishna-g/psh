# Desktop UI primitives: Radix → Base UI

Status: in progress (2026-10-21) on `feat/desktop-t3-theming`, after the React 19
upgrade; all five phases done, and the renderer imports no Radix package. The target is T3 Code's primitives
(`apps/web/src/components/ui` @ `b5a226e4`, MIT), which are shadcn's Base UI
flavour. T3 pins `@base-ui/react` ^1.4.1; we install 1.9.

## Why the change is contained

- **Radix is only in the wrappers.** Every Radix import lives in
  `renderer/src/ui/` (32 files). The 205 files that use `@/ui` never touch Radix
  directly.
- **Export names stay shadcn's.** The wrappers keep `DropdownMenu`,
  `TooltipContent`, `SelectItem` and the rest, as shadcn's Base UI flavour does.
  So consumers change props and class selectors, never imports. T3's own names
  (`MenuPopup`, `TooltipPopup`) are not adopted.
- **Positioning props move into the wrappers.** Base UI puts `side`, `align`,
  `sideOffset` and `collisionPadding` on a `Positioner` rather than on the
  content. The wrapper's `…Content` keeps accepting them and forwards them, so
  those 24 + 7 call sites do not change.

## Call-site impact

Measured on this branch, outside `ui/` unless noted.

### `asChild` → `render`: 156 uses in 76 files

| Part | Uses |
|---|---|
| TooltipTrigger | 46 |
| DropdownMenuTrigger | 27 |
| CollapsibleTrigger | 21 |
| PopoverTrigger | 7 |
| HoverCardTrigger | 5 |
| DialogClose | 4 |
| Button | 4 |
| others | 42 |

```tsx
// Radix
<TooltipTrigger asChild><Button size="icon">…</Button></TooltipTrigger>
// Base UI
<TooltipTrigger render={<Button size="icon" />}>…</TooltipTrigger>
```

- **How.** A codemod (ts-morph) rewrites each site. It moves the single child
  element into `render` and keeps that element's children as the trigger's
  children.
- **Hand fixes.** Sites whose child is a component that does not forward its ref
  and props need fixing by hand. Base UI fails loudly there, as Radix's Slot did.
- **No shim.** Each phase converts the call sites of the primitives it ports, so
  no `asChild` compatibility shim is left behind.
- **Button.** It drops `@radix-ui/react-slot` for Base UI's `useRender`. Its 6
  `asChild` sites become `render`. Unlike T3's, it does not force
  `type="button"`, so forms that rely on the default submit keep working.

### `data-[state=…]` → Base UI attributes: 165 uses, 22 files outside `ui/`

| Radix | Base UI | Where |
|---|---|---|
| `data-[state=open]` / `closed` on popups | `data-open` / `data-closed` | dialog, popover, menu, select, tooltip, preview card |
| `data-[state=open]` on a trigger | `data-popup-open` | menu, popover and select triggers |
| `data-[state=open]` on a collapsible | `data-panel-open` (trigger), `data-open` (panel) | collapsible, accordion |
| `data-[state=checked]` / `unchecked` | `data-checked` / `data-unchecked` | checkbox, switch, radio, menu checkbox items |
| `data-[state=on]` | `data-pressed` | toggle, toggle-group |
| `data-[state=active]` | `data-active` | tabs |
| `data-[highlighted]` | `data-highlighted` | menu and select items (no change) |
| `data-[side=…]` | `data-side` | positioned popups |

- **Counts.** 73 of the 165 are `open` and 46 are `closed`, mostly enter and exit
  animations.
- **Animations.** T3 animates with `data-starting-style` / `data-ending-style`
  transitions, not `tw-animate-css` keyframes. We switch when a wrapper is ported,
  so its open and close follow Base UI's mount timing.
- **Shared rule.** The `state-raised` utility and the interaction-states test
  rule follow the attribute rename: `data-pressed:state-raised`.
- **Tests and harnesses.** Selectors in tests and e2e harnesses that match
  `[data-state=…]` need the same rename. These are assistant-work-collapse,
  message-bubble-components, tool-ui, and the e2e chat-recovery, space-mr,
  space-connection-dialog, space-annotations and spaces.

### `--radix-*` variables

| Radix | Base UI |
|---|---|
| `--radix-*-trigger-width` | `--anchor-width` |
| `--radix-*-content-available-height` | `--available-height` |
| `--radix-*-content-transform-origin` | `--transform-origin` |

They are used inside the wrappers, and also in scratchpad-attachment,
model-picker and FolderPathField.

### Radix-only props

| Radix | Uses | Base UI |
|---|---|---|
| menu item `onSelect` | 27 | `onClick`. A handler that called `event.preventDefault()` to stay open becomes `closeOnClick={false}` |
| `onCloseAutoFocus` | 15 | `finalFocus` on the popup |
| `onOpenAutoFocus` | 8 | `initialFocus` on the popup |
| `delayDuration` | 6 | `delay` |
| `onPointerDownOutside` | 5 | the root's `onOpenChange(open, details)`. Check `details.reason` and call `details.cancel()` |
| `onEscapeKeyDown` | 4 | same as above |
| `onInteractOutside` | 1 | same as above |
| `forceMount` | 1 | `keepMounted` |
| ToggleGroup `type="single"` | 16 | kept. The wrapper maps `type` onto Base UI's `multiple` and its arrays, and hands single groups a string (`''` when nothing is pressed), as Radix did |

`preventDefault()` in `onCloseAutoFocus` usually means "don't send focus back".
That becomes `finalFocus={false}`.

## Primitive by primitive

| Wrapper | Consumers (files/uses) | Becomes |
|---|---|---|
| Separator | 31/49 | Base UI Separator |
| Switch | 17/28 | Base UI Switch |
| Checkbox | 6/8 | Base UI Checkbox |
| Progress | 3 | Base UI Progress |
| Avatar | 9/27 | Base UI Avatar |
| Slider | 1 | Base UI Slider |
| RadioGroup | 1 | Base UI RadioGroup + Radio |
| Label | 7/10 | a plain `<label>` (Base UI has none outside Field) |
| AspectRatio | — | CSS `aspect-ratio` |
| Toggle, ToggleGroup, SegmentedControl | 15/48, 13/39, 6/7 | Base UI Toggle / ToggleGroup |
| Collapsible | 20/75 | Base UI Collapsible (`CollapsibleContent` wraps `Collapsible.Panel`) |
| Tabs | 3/42 | Base UI Tabs |
| ScrollArea | 15/16 | Base UI ScrollArea |
| Tooltip | 25/140 | Base UI Tooltip, with T3's scroll-dismiss area |
| Popover | 8/36 | Base UI Popover |
| HoverCard | 5/15 | Base UI PreviewCard (names kept) |
| Dialog, Sheet | 31/213 | Base UI Dialog; Sheet as T3 builds it |
| DropdownMenu | 24/220 | Base UI Menu |
| Select | 20/183 | Base UI Select |
| ContextMenu, NavigationMenu, AlertDialog | 0 | ported only if they are kept; otherwise deleted |
| Drawer | 1 | Base UI Drawer (Vaul removed) |
| Command (cmdk), toasts (sonner), Resizable | — | unchanged for now |

**Select is the riskiest.**
- `Select.Value` shows the raw value unless the root gets an `items` map or the
  value gets a render function. Every Select needs one, or the trigger shows ids.
- The popup aligns the selected item over the trigger by default
  (`alignItemWithTrigger`). We keep Radix's dropdown placement with
  `alignItemWithTrigger={false}` unless the design wants T3's behaviour.

## Things phase 1 taught

- **Spans, not buttons.** Switch, Checkbox and Radio render a `<span>` with a
  hidden input, so `disabled:` selectors become `data-disabled:`, and Label
  matches `peer-data-disabled` as well as `peer-disabled`.
- **Slider focus.** Focus lands on a hidden input inside the slider thumb, so its
  ring is `has-[:focus-visible]:`.
- **Slider thumb.** It sits in a `Control`, outside the track's
  `overflow-hidden`. `thumbAlignment="edge-client-only"` keeps Radix's
  thumb-inside-the-track travel. Plain `"edge"` also injects an inline
  pre-hydration `<script>`, which a client-rendered app does not need.
- **Slider types.** The wrapper is generic over the value, so a scalar `value`
  gets a scalar back. `onValueCommit` becomes `onValueCommitted`.

## Things phase 2 taught

- **Toggle groups are buttons.** A single-select Base UI ToggleGroup is a row of
  `aria-pressed` buttons, as in T3, not a radiogroup with `aria-checked`. The
  e2e checks read `aria-pressed`.
- **No more trigger clash.** Selection styling is `data-pressed:`. This also
  ends the clash with a wrapping Tooltip trigger's `data-state`, which made the
  Space switcher style itself by `aria-checked`.
- **Controls looked up by id.** A Switch or Checkbox given an `id` puts it on its
  hidden `<input>`, so `<label htmlFor>` still works. Tests that look the control
  up by id read `.checked`, not `aria-checked`.
- **Collapsible.** The chevron groups sit on triggers, so
  `group-data-[state=open]` becomes `group-data-panel-open`. Panel styles use
  `data-open`, and `forceMount` becomes `keepMounted`.
- **ScrollArea.** It drops Radix's `display: table` child wrapper and the
  `[data-radix-scroll-area-viewport]>div]:block!` hacks that undid it. The bar
  shows on hover or scroll, as Radix's default did.
- **Codemod.** `asChild` sites are rewritten by a TypeScript-AST codemod. It
  reports conditional `asChild` and multi-child sites instead of guessing.

## Things phase 3 taught

- **Focus and dismissal props stay on the content.** Keeping `onOpenAutoFocus`,
  `onEscapeKeyDown` and the rest there, rather than rewriting about 30 subtle
  sites, is a deliberate departure from T3. `ui/overlay-events.ts` translates
  them once:
  - the focus hooks become `initialFocus` / `finalFocus` functions;
  - the content hands its dismissal handlers to the root, whose cancellable
    `onOpenChange` consults them by `reason` (`escape-key`, `outside-press`,
    `focus-out`).
  `preventDefault()` keeps its Radix meaning at every call site.
- **Positioning.** It moves to a `Positioner` inside the wrappers. PopoverAnchor
  sets the Positioner's `anchor`, either an element given as `render` or a
  virtual element read on every update.
- **Delays.** Base UI takes delays on the trigger or provider.
  `TooltipProvider delayDuration` and `HoverCard openDelay/closeDelay` are
  forwarded there.
- **Animations.** Radix's keyframes give way to `data-starting-style` /
  `data-ending-style` transitions (`POPUP_TRANSITION_CLASS`).
- **Tooltip role.** The tooltip popup sets `role="tooltip"` itself, which Base
  UI leaves off.
- **Drag region.** Positioners carry `data-floating`, which joins the no-drag
  list that Radix's popper wrapper was on, so popups over the titlebar stay
  clickable.
- **Sheet.** It is built on Base UI's dialog, as T3 builds it. cmdk keeps its
  own Radix dialog dependency.

## Things phases 4 and 5 taught

- **Menus.**
  - One set of item parts (`ui/menu-parts.tsx`) serves both dropdown and
    context menus, as Base UI shares Menu's parts.
  - Items keep `onSelect`, mapped onto `onClick`. Its `preventDefault()` calls
    Base UI's `preventBaseUIHandler()`, so the menu stays open as it did.
  - Checkbox and radio items close on choose, as Radix's did. Highlight styles
    read `data-highlighted`, and `textValue` becomes Base UI's `label`.
  - A trigger rendered as something other than a `<button>` (the anchored
    action menu's `<span>`) sets `nativeButton={false}`.
  - Tooltip-on-menu-trigger nests as
    `<TooltipTrigger render={<DropdownMenuTrigger render={<Button/>} />}>`.
- **Select.**
  - Base UI would show raw values and mounts its list only on first use.
    SelectContent therefore reads the labels off its SelectItem elements up
    front, mounted items also record their own, and SelectValue shows them.
  - Values stay strings, with `''` for none.
  - The list drops below the trigger (`alignItemWithTrigger={false}`).
- **Our own `asChild`.** Sidebar, breadcrumb, bubble, marker and attachment
  components take a `render` prop through `ui/render-element.tsx` (Base UI's
  `useRender`), which retires `@radix-ui/react-slot`.
- **Removed.** NavigationMenu and AspectRatio had no users and are deleted.
  `components.json` names shadcn's Base UI flavour (`base-mira`), as T3's does.
- **Still on Radix.** cmdk keeps its own Radix dialog dependency.
- **Drawer.** Vaul's Radix dialog locked body pointer events and trapped
  focus, so a Base UI select inside it (Catch up's time window) could not be
  used. `ui/drawer.tsx` is on Base UI's Drawer, and Vaul is gone
  (tests/e2e/drawer-select.test.mts). Swipe-ignore regions use
  `data-base-ui-swipe-ignore`.

## Phases

Each phase is one commit. It ports the wrappers, converts their call sites and
selectors, and keeps tsc at baseline and the suites green.

1. **Leaf controls.** Separator, Switch, Checkbox, Progress, Avatar, Slider,
   RadioGroup, Label, Button's `render`, plus `@base-ui/react` itself.
2. **Toggle, ToggleGroup, SegmentedControl, Collapsible, Tabs, ScrollArea.**
3. **Overlays.** Tooltip, Popover, HoverCard, Dialog, Sheet.
4. **Menus and Select.**
5. **Cleanup.**
   - Remove the `@radix-ui/*` packages and `--radix-*` leftovers.
   - Delete the unused wrappers.
   - Update `package-dependencies.test.cjs` and `components.json` (base flavour).

## Verification

- **Each phase.** Run desktop tsc against the baseline (17) and the cjs and mts
  suites against master's failures.
- **After phases 3 and 4.** Walk the dev app in light and dark:
  - menus open from the sidebar, composer and titlebar;
  - dialog focus returns to its trigger;
  - tooltips don't stick while scrolling;
  - Selects show labels, not ids.
- **No component tests.** The repo has no DOM test library, so behaviour checks
  stay in the e2e harnesses. The source-text ratchet rules out tests that grep
  the source.
