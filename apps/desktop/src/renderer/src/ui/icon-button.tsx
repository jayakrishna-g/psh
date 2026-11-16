import * as React from 'react';
import type { IconType } from 'react-icons';

import { Button, type ButtonProps } from '@/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/ui/tooltip';
import { cn } from '@/lib/utils';

type IconButtonProps = Omit<ButtonProps, 'children' | 'size'> & {
  icon: IconType;
  label: string;
  size?: Extract<ButtonProps['size'], 'icon' | 'icon-sm' | 'icon-xs'>;
  tooltip?: React.ReactNode;
};

const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  ({ icon: Icon, label, tooltip, className, size = 'icon-sm', variant = 'ghost', ...props }, ref) => {
    const button = (
      <Button
        ref={ref}
        type={props.type ?? 'button'}
        variant={variant}
        size={size}
        aria-label={label}
        title={typeof tooltip === 'undefined' ? label : undefined}
        className={cn('shrink-0', className)}
        {...props}
      >
        <Icon aria-hidden />
      </Button>
    );

    if (!tooltip) return button;

    return (
      <Tooltip>
        <TooltipTrigger render={button} />
        <TooltipContent side="bottom">{tooltip}</TooltipContent>
      </Tooltip>
    );
  },
);
IconButton.displayName = 'IconButton';

type ToolbarButtonProps = ButtonProps & {
  label?: string;
};

const ToolbarButton = React.forwardRef<HTMLButtonElement, ToolbarButtonProps>(
  ({ className, size = 'sm', label, ...props }, ref) => (
    <Button
      ref={ref}
      size={size}
      aria-label={label ?? props['aria-label']}
      title={props.title ?? label}
      className={cn('h-7 shrink-0 px-2 text-xs', className)}
      {...props}
    />
  ),
);
ToolbarButton.displayName = 'ToolbarButton';

export { IconButton, ToolbarButton };
