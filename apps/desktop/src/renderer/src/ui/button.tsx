import { mergeProps } from "@base-ui/react/merge-props"
import { useRender } from "@base-ui/react/use-render"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

// T3 Code's button at its desktop density: T3 writes `h-9 sm:h-8` and the
// like, but a call site's `h-7` would lose to `sm:h-8` in a window this
// wide, so each pair is folded to its `sm:` value here (as in the other ui/
// files ported from T3).
const buttonVariants = cva(
  "[--control-icon-color:currentColor] [&_svg]:-mx-0.5 relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-[var(--control-radius)] border font-medium outline-none transition-[box-shadow,scale] [&:not([aria-haspopup]):not(:disabled):not([aria-disabled=true])]:will-change-[scale] [&:active:not([aria-haspopup])]:scale-[0.97] before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--control-radius)-1px)] pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-64 aria-disabled:cursor-not-allowed aria-disabled:opacity-64 text-sm [&_svg:not([class*='text-'])]:text-[var(--control-icon-color)] [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    defaultVariants: {
      size: "default",
      variant: "default",
    },
    variants: {
      size: {
        compact:
          "h-7 gap-1 rounded-md px-[calc(--spacing(2)-1px)] text-xs before:rounded-[calc(var(--radius-md)-1px)] [&_svg:not([class*='size-'])]:size-3.5",
        default: "px-[calc(--spacing(3)-1px)] h-8",
        icon: "size-8",
        "icon-lg": "size-9",
        "icon-micro":
          "size-5 rounded-sm p-0 before:rounded-[calc(var(--radius-sm)-1px)] [&_svg:not([class*='size-'])]:size-3",
        "icon-tiny": "size-4 p-0 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-7",
        "icon-xl":
          "size-10 [&_svg:not([class*='size-'])]:size-4.5",
        "icon-xs":
          "size-6 not-in-data-[slot=input-group]:[&_svg:not([class*='size-'])]:size-3.5",
        lg: "px-[calc(--spacing(3.5)-1px)] h-9",
        micro:
          "h-5 gap-1 rounded-sm px-[calc(--spacing(1.5)-1px)] before:rounded-[calc(var(--radius-sm)-1px)] text-2xs [&_svg:not([class*='size-'])]:size-3",
        sm: "gap-1.5 px-[calc(--spacing(2.5)-1px)] h-7",
        "sm-multiline":
          "gap-1.5 px-[calc(--spacing(2.5)-1px)] py-[calc(--spacing(1)-1px)] whitespace-normal min-h-7",
        xl: "px-[calc(--spacing(4)-1px)] h-10 text-base [&_svg:not([class*='size-'])]:size-4.5",
        xs: "gap-1 px-[calc(--spacing(2)-1px)] h-6 text-xs [&_svg:not([class*='size-'])]:size-3.5",
      },
      variant: {
        default:
          "not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)] border-primary bg-primary text-primary-foreground shadow-primary/24 shadow-xs [:active,[data-pressed]]:inset-shadow-[0_1px_--theme(--color-black/8%)] [:disabled,:active,[data-pressed]]:shadow-none hover:bg-primary/90 data-pressed:bg-primary/90",
        destructive:
          "not-disabled:inset-shadow-[0_1px_--theme(--color-white/16%)] border-destructive bg-destructive text-white shadow-destructive/24 shadow-xs [:active,[data-pressed]]:inset-shadow-[0_1px_--theme(--color-black/8%)] [:disabled,:active,[data-pressed]]:shadow-none hover:bg-destructive/90 data-pressed:bg-destructive/90",
        "destructive-outline":
          "border-input bg-control-raised not-dark:bg-clip-padding text-destructive-foreground shadow-xs/5 not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:not-disabled:before:shadow-[0_-1px_--theme(--color-white/2%)] dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [:disabled,:active,[data-pressed]]:shadow-none hover:border-destructive/32 data-pressed:border-destructive/32 hover:bg-destructive/4 data-pressed:bg-destructive/4",
        ghost:
          "[--control-icon-color:var(--contrast-muted-foreground)] border-transparent text-foreground hover:bg-hover data-pressed:bg-hover",
        "ghost-muted":
          "[--control-icon-color:currentColor] border-transparent text-muted-foreground hover:bg-hover data-pressed:bg-hover hover:text-foreground data-pressed:text-foreground",
        "ghost-destructive":
          "[--control-icon-color:currentColor] border-transparent text-muted-foreground hover:bg-hover data-pressed:bg-hover hover:text-destructive data-pressed:text-destructive",
        glass:
          "surface-glass [--control-icon-color:var(--contrast-muted-foreground)] rounded-full border-border/60 text-foreground shadow-sm before:rounded-full hover:border-border data-pressed:border-border",
        link: "border-transparent underline-offset-4 hover:underline data-pressed:underline",
        "media-close":
          "[--control-icon-color:currentColor] border-transparent bg-black/65 text-white shadow-sm ring-1 ring-white/20 hover:bg-black/80 data-pressed:bg-black/80 focus-visible:ring-white",
        "media-navigation":
          "[--control-icon-color:currentColor] absolute top-1/2 z-20 -translate-y-1/2 border-transparent text-white/90 [:hover,[data-pressed]]:bg-white/10 [:hover,[data-pressed]]:text-white focus-visible:ring-white focus-visible:ring-offset-transparent",
        outline:
          "[--control-icon-color:var(--contrast-muted-foreground)] border-input bg-control-raised not-dark:bg-clip-padding text-foreground shadow-xs/5 not-disabled:not-active:not-data-pressed:before:shadow-[0_1px_--theme(--color-black/4%)] dark:not-disabled:before:shadow-[0_-1px_--theme(--color-white/2%)] dark:not-disabled:not-active:not-data-pressed:before:shadow-[0_-1px_--theme(--color-white/6%)] [:disabled,:active,[data-pressed]]:shadow-none hover:bg-hover/50 data-pressed:bg-hover/50 dark:hover:bg-input/64 dark:data-pressed:bg-input/64",
        overlay: "border-transparent bg-black/70 text-white/65 hover:bg-black/90 data-pressed:bg-black/90",
        secondary:
          "border-transparent bg-secondary text-secondary-foreground [:active,[data-pressed]]:bg-secondary/80 hover:bg-secondary/90 data-pressed:bg-secondary/90",
        "warning-outline":
          "border-warning/32 bg-warning-surface text-warning-foreground shadow-xs/5 [:disabled,:active,[data-pressed]]:shadow-none hover:border-warning/40 data-pressed:border-warning/40 hover:bg-warning/16 data-pressed:bg-warning/16 dark:hover:bg-warning/24 dark:data-pressed:bg-warning/24",
      },
    },
  },
);

type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>
type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>

export interface ButtonProps
  extends useRender.ComponentProps<"button">,
    VariantProps<typeof buttonVariants> {}

/**
 * Renders a `<button>`, or the element passed as `render` (a link, say) with
 * the button's look. Unlike T3's it leaves `type` alone, so a Button in a form
 * still submits it.
 */
function Button({ className, variant, size, render, ...props }: ButtonProps) {
  return useRender({
    defaultTagName: "button",
    render,
    props: mergeProps<"button">(
      { className: cn(buttonVariants({ variant, size, className })), "data-slot": "button" } as useRender.ElementProps<"button">,
      props,
    ),
  })
}

export { Button, buttonVariants, type ButtonSize, type ButtonVariant }
