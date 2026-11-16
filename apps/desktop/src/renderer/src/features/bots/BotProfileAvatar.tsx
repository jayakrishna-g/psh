import { avatarInitials } from "@/lib/avatar-initials";
import { cn } from "@/lib/utils";
import { Avatar, AvatarFallback } from "@/ui/avatar";
import type { CompanyBot } from "./api";

export function BotProfileAvatar({
  mine = false,
  botId,
  bot,
  className,
}: {
  mine?: boolean;
  botId?: string;
  bot?: CompanyBot;
  className?: string;
}) {
  const initials = mine ? "ME" : avatarInitials(bot?.name || botId || "Bot");
  return (
    <Avatar
      className={cn(
        "size-8 shrink-0 rounded-full border border-border/60 bg-muted/60",
        className,
      )}
      aria-hidden
    >
      <AvatarFallback className="rounded-full bg-transparent font-sans text-xs font-semibold leading-none tracking-tight text-foreground/85">
        {initials}
      </AvatarFallback>
    </Avatar>
  );
}
