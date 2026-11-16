import * as React from "react";
import { Drawer as DrawerPrimitive } from "@base-ui/react/drawer";

import { cn } from "@/lib/utils";
import { GLASS_OVERLAY_CLASS, MODAL_SURFACE_CLASS } from "@/ui/menu-surface";

type DrawerDirection = "top" | "bottom" | "left" | "right";

const SWIPE_DIRECTION = {
  top: "up",
  bottom: "down",
  left: "left",
  right: "right",
} as const satisfies Record<DrawerDirection, DrawerPrimitive.Root.Props["swipeDirection"]>;

type DrawerProps = Omit<DrawerPrimitive.Root.Props, "swipeDirection" | "onOpenChange"> & {
  /** The edge the drawer slides in from; swiping back towards it dismisses. */
  direction?: DrawerDirection;
  onOpenChange?: (open: boolean) => void;
};

/**
 * A Base UI drawer, so selects and menus inside it share its focus and
 * pointer handling: Vaul's Radix dialog left their portals unusable.
 */
function Drawer({ direction = "bottom", onOpenChange, ...props }: DrawerProps) {
  return (
    <DrawerPrimitive.Root
      swipeDirection={SWIPE_DIRECTION[direction]}
      onOpenChange={onOpenChange && ((open) => onOpenChange(open))}
      {...props}
    />
  );
}

function DrawerTrigger(props: DrawerPrimitive.Trigger.Props) {
  return <DrawerPrimitive.Trigger data-slot="drawer-trigger" {...props} />;
}

const DrawerPortal = DrawerPrimitive.Portal;

function DrawerClose(props: DrawerPrimitive.Close.Props) {
  return <DrawerPrimitive.Close data-slot="drawer-close" {...props} />;
}

function DrawerOverlay({ className, ...props }: DrawerPrimitive.Backdrop.Props) {
  return (
    <DrawerPrimitive.Backdrop
      data-slot="drawer-overlay"
      className={cn(
        "fixed inset-0 z-50 transition-opacity duration-300 data-starting-style:opacity-0 data-ending-style:opacity-0",
        GLASS_OVERLAY_CLASS,
        className,
      )}
      {...props}
    />
  );
}

// Off-screen in the drawer's direction while entering and leaving; the swipe
// variables follow the pointer while it is dragged back.
const DIRECTION_CLASS: Record<DrawerDirection, string> = {
  bottom:
    "inset-x-0 bottom-0 mt-24 h-auto rounded-t-[10px] translate-y-(--drawer-swipe-movement-y) data-starting-style:translate-y-full data-ending-style:translate-y-full",
  top: "inset-x-0 top-0 mb-24 h-auto rounded-b-[10px] translate-y-(--drawer-swipe-movement-y) data-starting-style:-translate-y-full data-ending-style:-translate-y-full",
  left: "inset-y-0 left-0 h-full w-[480px] max-w-[92vw] rounded-r-2xl border-r translate-x-(--drawer-swipe-movement-x) data-starting-style:-translate-x-full data-ending-style:-translate-x-full",
  right:
    "inset-y-0 right-0 h-full w-[480px] max-w-[92vw] rounded-l-2xl border-l translate-x-(--drawer-swipe-movement-x) data-starting-style:translate-x-full data-ending-style:translate-x-full",
};

type DrawerContentProps = DrawerPrimitive.Popup.Props & {
  direction?: DrawerDirection;
};

function DrawerContent({ className, children, direction = "bottom", ...props }: DrawerContentProps) {
  return (
    <DrawerPortal>
      <DrawerOverlay />
      {/* The viewport carries Base UI's swipe-to-dismiss handling. */}
      <DrawerPrimitive.Viewport data-slot="drawer-viewport" className="fixed inset-0 z-50">
        <DrawerPrimitive.Popup
          data-slot="drawer-content"
          className={cn(
            "fixed z-50 flex flex-col outline-hidden transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] data-swiping:duration-0 data-swiping:select-none",
            MODAL_SURFACE_CLASS,
            DIRECTION_CLASS[direction],
            className,
          )}
          {...props}
        >
          {direction === "bottom" || direction === "top" ? (
            <div
              className={cn(
                "mx-auto h-2 w-[100px] rounded-full bg-muted",
                direction === "bottom" ? "mt-4" : "mb-4 order-last",
              )}
            />
          ) : (
            <div
              className={cn(
                "absolute top-1/2 h-20 w-1 -translate-y-1/2 rounded-full bg-muted",
                direction === "right" ? "left-2" : "right-2",
              )}
            />
          )}
          {children}
        </DrawerPrimitive.Popup>
      </DrawerPrimitive.Viewport>
    </DrawerPortal>
  );
}

const DrawerHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("grid gap-1.5 p-4 text-center sm:text-left", className)}
    {...props}
  />
);
DrawerHeader.displayName = "DrawerHeader";

const DrawerFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("mt-auto flex flex-col gap-2 p-4", className)}
    {...props}
  />
);
DrawerFooter.displayName = "DrawerFooter";

function DrawerTitle({ className, ...props }: DrawerPrimitive.Title.Props) {
  return (
    <DrawerPrimitive.Title
      className={cn(
        "text-base font-semibold leading-none tracking-tight",
        className,
      )}
      {...props}
    />
  );
}

function DrawerDescription({ className, ...props }: DrawerPrimitive.Description.Props) {
  return (
    <DrawerPrimitive.Description
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

export {
  Drawer,
  DrawerPortal,
  DrawerOverlay,
  DrawerTrigger,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription,
};
