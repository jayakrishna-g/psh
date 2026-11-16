import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * T3 Code's input look on a single `<input>`. T3 wraps its input in a styled
 * span; call sites here size and pad the input itself (`pl-9` beside a search
 * icon, `h-7` in dense rows), so the frame stays on the element they style.
 */
export const INPUT_FRAME_CLASS =
  "w-full min-w-0 rounded-lg border border-input bg-control-field not-dark:bg-clip-padding text-foreground shadow-xs/5 outline-none ring-ring/24 transition-shadow placeholder:text-placeholder focus-visible:border-ring focus-visible:shadow-none focus-visible:ring-[3px] aria-invalid:border-destructive/36 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive/16 disabled:cursor-not-allowed disabled:opacity-64 text-sm dark:aria-invalid:ring-destructive/24"

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type, ...props }, ref) => {
    return (
      <input
        type={type}
        data-slot="input"
        className={cn(
          INPUT_FRAME_CLASS,
          "flex px-[calc(--spacing(3)-1px)] h-7.5 [transition:background-color_5000000s_ease-in-out_0s,box-shadow_150ms]",
          type === "search" &&
            "[&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none",
          type === "number" &&
            "[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
          type === "file" &&
            "text-muted-foreground file:me-3 file:border-0 file:bg-transparent file:font-medium file:text-foreground file:text-sm",
          className
        )}
        ref={ref}
        {...props}
      />
    )
  }
)
Input.displayName = "Input"

export { Input }
