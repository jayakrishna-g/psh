import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { PanelLeft, RotateCw, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { SidebarReopenControl } from "@/shell/SidebarReopenControl";
import { shouldUseCustomTitleBar } from "@/shell/custom-title-bar";
import { useDesktopTitleBarSlot } from "@/shell/desktop-titlebar-slot";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { PanelHeader, PanelToolbar } from "@/ui/panel";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";
import { BotProfileAvatar } from "./BotProfileAvatar";
import type { CompanyBot } from "./api";

export function BotConversationHeader({
  bot,
  onBack,
  onRemove,
  onRefresh,
  refreshing,
}: {
  bot: CompanyBot;
  onBack: () => void;
  onRemove?: () => void;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const { t } = useTranslation("bots");
  const customTitleBar = shouldUseCustomTitleBar();
  const title = useMemo(
    () => (
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                className="md:hidden"
                onClick={onBack}
                aria-label={t("show_bots")}
              >
                <PanelLeft aria-hidden />
              </Button>
            }
          />
          <TooltipContent>{t("show_bots")}</TooltipContent>
        </Tooltip>
        <BotProfileAvatar bot={bot} className="size-7" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm font-medium leading-4">
              {bot.name}
            </h2>
            {bot.source === "personal" && (
              <Badge variant="secondary" size="sm">
                {t("personal_bot")}
              </Badge>
            )}
          </div>
          <p
            title={bot.description}
            className="truncate text-2xs leading-4 text-muted-foreground"
          >
            {bot.description ||
              t(bot.kind === "a2a" ? "a2a_bot" : "chat_completions_bot")}
          </p>
        </div>
      </div>
    ),
    [bot, onBack, t],
  );
  const actions = useMemo(
    () => (
      <PanelToolbar className="no-drag shrink-0">
        {onRemove && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={t("remove_named_bot", { name: bot.name })}
                  onClick={onRemove}
                >
                  <Trash2 aria-hidden />
                </Button>
              }
            />
            <TooltipContent>{t("remove_bot")}</TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("refresh_conversation")}
                disabled={refreshing}
                onClick={onRefresh}
              >
                <RotateCw
                  aria-hidden
                  className={cn(
                    refreshing && "animate-spin motion-reduce:animate-none",
                  )}
                />
              </Button>
            }
          />
          <TooltipContent>{t("refresh_conversation")}</TooltipContent>
        </Tooltip>
      </PanelToolbar>
    ),
    [
      bot.name,
      onRemove,
      onRefresh,
      refreshing,
      t,
    ],
  );
  const slot = useMemo(
    () =>
      customTitleBar
        ? {
            title,
            titleLabel: bot.name,
            right: actions,
          }
        : null,
    [customTitleBar, title, bot.name, actions],
  );
  const titlebarContent = useDesktopTitleBarSlot(slot);

  if (customTitleBar) return titlebarContent;
  return (
    <header className="shrink-0">
      <PanelHeader className="drag h-11 gap-2.5 px-3">
        <SidebarReopenControl className="md:hidden" />
        {title}
        {actions}
      </PanelHeader>
    </header>
  );
}
