import type * as React from 'react';
import { useRender } from '@base-ui/react/use-render';

/** An element to render in place of a component's own tag, as Base UI parts take it. */
export type RenderProp = useRender.ComponentProps<'div'>['render'];

/**
 * Renders `as`, or the element given as `render` with these props merged onto
 * it: the `render` prop for this app's own components, as Base UI's parts
 * have it.
 */
export function RenderElement<Tag extends keyof React.JSX.IntrinsicElements>({
  as,
  render,
  ...props
}: { as: Tag; render?: RenderProp } & React.ComponentProps<Tag>) {
  return useRender({ defaultTagName: as, render, props: props as Record<string, unknown> });
}
