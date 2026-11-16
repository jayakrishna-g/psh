import { useId, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";
import { BotProfileAvatar } from "./BotProfileAvatar";
import type { CompanyBot } from "./api";

export function BotDirectoryList({
  bots,
  selectedId,
  onSelect,
  buttonRefs,
}: {
  bots: CompanyBot[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  buttonRefs: RefObject<Map<string, HTMLButtonElement>>;
}) {
  const { t } = useTranslation("bots");
  const id = useId();
  const nameCounts = new Map<string, number>();
  for (const bot of bots)
    nameCounts.set(bot.name, (nameCounts.get(bot.name) ?? 0) + 1);
  const groups = [
    {
      key: "company",
      label: t("company_bots"),
      bots: bots.filter((bot) => bot.source !== "personal"),
    },
    {
      key: "personal",
      label: t("your_bots"),
      bots: bots.filter((bot) => bot.source === "personal"),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      {groups
        .filter((group) => group.bots.length > 0)
        .map((group) => (
          <section key={group.key} aria-labelledby={`${id}-${group.key}`}>
            <div className="flex items-center gap-2 px-2 pb-1.5 pt-1">
              <h2
                id={`${id}-${group.key}`}
                className="text-2xs font-medium text-muted-foreground"
              >
                {group.label}
              </h2>
              <span
                aria-hidden
                className="text-2xs tabular-nums text-muted-foreground"
              >
                {group.bots.length}
              </span>
            </div>
            <ul aria-label={group.label} className="flex flex-col gap-0.5">
              {group.bots.map((bot) => (
                <li key={bot.id}>
                  <Button
                    variant="ghost"
                    ref={(element) => {
                      if (element) buttonRefs.current.set(bot.id, element);
                      else buttonRefs.current.delete(bot.id);
                    }}
                    type="button"
                    aria-pressed={selectedId === bot.id}
                    className={cn(
                      "group h-auto w-full min-w-0 justify-start gap-2.5 rounded-lg px-2 py-2 text-left",
                      selectedId === bot.id && "state-selected",
                    )}
                    onClick={() => onSelect(bot.id)}
                  >
                    <BotProfileAvatar bot={bot} className="size-8" />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-baseline gap-2">
                        <span className="truncate text-sm font-medium">
                          {bot.name}
                        </span>
                        {(nameCounts.get(bot.name) ?? 0) > 1 && (
                          <span className="shrink-0 text-2xs">
                            {bot.id.slice(-8)}
                          </span>
                        )}
                      </span>
                      <span
                        className={cn(
                          "truncate text-xs font-normal leading-4",
                          selectedId === bot.id
                            ? "text-foreground"
                            : "text-muted-foreground group-hover:text-foreground group-focus-visible:text-foreground",
                        )}
                      >
                        {bot.description ||
                          t(bot.kind === "a2a" ? "a2a_bot" : "chat_completions_bot")}
                      </span>
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        ))}
    </div>
  );
}
