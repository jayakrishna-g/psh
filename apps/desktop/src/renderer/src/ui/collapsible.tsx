import { Collapsible as CollapsiblePrimitive } from '@base-ui/react/collapsible';

/**
 * A panel that grows to its height and shrinks back instead of appearing at
 * full size: inside a popover anchored below it, the growth moves the panel's
 * top, which is jarring when it happens in one frame. The panel clips its
 * contents while it moves, so focus rings inside it are drawn inset.
 */
export const COLLAPSIBLE_HEIGHT_TRANSITION_CLASS =
  'h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-200 ease-out data-starting-style:h-0 data-ending-style:h-0 motion-reduce:transition-none';

/**
 * Base UI's collapsible under shadcn's names. The root and panel carry
 * `data-open`/`data-closed`; the trigger carries `data-panel-open`. The panel
 * sizes itself through `--collapsible-panel-height`.
 */
function Collapsible(props: CollapsiblePrimitive.Root.Props) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />;
}

function CollapsibleTrigger(props: CollapsiblePrimitive.Trigger.Props) {
  return <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />;
}

function CollapsibleContent(props: CollapsiblePrimitive.Panel.Props) {
  return <CollapsiblePrimitive.Panel data-slot="collapsible-content" {...props} />;
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
