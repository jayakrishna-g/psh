import { useMemo } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useUser } from "@/providers/host-state-provider";
import { useActiveSpace } from "@/providers/space-provider";
import { useSpaceActionOwner } from "@/features/spaces/use-space-action-owner";
import { BotsContent } from "./BotsContent";

export function BotsPage() {
  const { bot } = useSearch({ from: "/_app/bots/" });
  const navigate = useNavigate({ from: "/bots/" });
  const { activeSpace } = useActiveSpace();
  const accountId = useUser()?.id ?? "";
  const { key, enabled, tryCapture } = useSpaceActionOwner(["bots"]);
  const connection = useMemo(
    () => ({
      accountId,
      runtimeUrl: activeSpace.runtimeUrl ?? "",
      key: key,
      enabled: enabled,
      isCurrent: () => tryCapture() !== null,
    }),
    [
      accountId,
      activeSpace.runtimeUrl,
      enabled,
      key,
      tryCapture,
    ],
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      {accountId && (
        <BotsContent
          key={key}
          connection={connection}
          selectedId={bot ?? null}
          onSelect={(id) => void navigate({ search: { bot: id ?? undefined } })}
        />
      )}
    </div>
  );
}
