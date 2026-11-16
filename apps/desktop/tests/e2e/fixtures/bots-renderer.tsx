import type {} from "./bots-test-globals";
import { StrictMode, useMemo, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useNavigate,
  useSearch,
} from "@tanstack/react-router";
import i18next from "i18next";
import enBots from "../../../../../packages/localization/renderer/en/bots.json";
import enCommon from "../../../../../packages/localization/renderer/en/common.json";
import enSidebar from "../../../../../packages/localization/renderer/en/sidebar.json";
import {
  DesktopTitleBarSlotProvider,
  DesktopTitleBarSlotTarget,
} from "../../../src/renderer/src/shell/desktop-titlebar-slot";
import { validateBotsSearch } from "../../../src/renderer/src/features/bots/navigation";
import { setAppearanceMode } from "../../../src/renderer/src/lib/theme/store";
import "../../../src/renderer/src/globals.css";

const customTitleBar = location.hash === "#custom-titlebar";
Object.assign(window, {
  botsOpenedCardUrls: [],
  electronAPI: {
    platform: "darwin",
    customTitleBar,
    onHostMessage: () => () => {},
    onDesktopState: () => () => {},
    sendMessage: () => {},
    openExternalUrl: async (url: string) => {
      window.botsOpenedCardUrls.push(url);
    },
  },
});
const [{ BotsContent }, { SidebarProvider, useSidebar }, { TooltipProvider }] =
  await Promise.all([
    import("../../../src/renderer/src/features/bots/BotsContent"),
    import("../../../src/renderer/src/ui/sidebar"),
    import("../../../src/renderer/src/ui/tooltip"),
  ]);

await i18next.init({
  lng: "en",
  resources: { en: { bots: enBots, common: enCommon, sidebar: enSidebar } },
  defaultNS: "bots",
  interpolation: { escapeValue: false },
});
const client = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
});
function setDark(dark: boolean) {
  setAppearanceMode(dark ? "dark" : "light");
}
setDark(true);
const liveImageUrls = new Set<string>();
const createImageUrl = URL.createObjectURL.bind(URL);
const revokeImageUrl = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = (blob) => {
  const url = createImageUrl(blob);
  if (blob instanceof Blob && blob.type.startsWith("image/"))
    liveImageUrls.add(url);
  return url;
};
URL.revokeObjectURL = (url) => {
  liveImageUrls.delete(url);
  revokeImageUrl(url);
};

function Harness() {
  const { setOpen } = useSidebar();
  const { bot } = useSearch({ strict: false }) as { bot?: string };
  const navigate = useNavigate();
  const [accountId, setAccount] = useState("user-1");
  const [connected, setConnected] = useState(true);
  const current = useRef({ accountId, connected });
  useLayoutEffect(() => {
    current.current = { accountId, connected };
  }, [accountId, connected]);
  useLayoutEffect(() => {
    Object.assign(window, {
      botsTest: {
        setAccount,
        setConnected,
        setDark,
        setSidebarOpen: setOpen,
        liveImages: () => liveImageUrls.size,
        messagesFetching: () =>
          client.isFetching({ queryKey: ["bot-messages"] }),
      },
    });
  }, []);
  const connection = useMemo(
    () => ({
      accountId,
      runtimeUrl: location.origin,
      key: accountId,
      enabled: connected,
      isCurrent: () =>
        current.current.accountId === accountId && current.current.connected,
    }),
    [accountId, connected],
  );
  return (
    <div className="flex h-screen min-w-0 flex-1 flex-col bg-background text-foreground">
      {customTitleBar && (
        <header
          aria-label="App title bar"
          className="flex h-11 shrink-0 items-center gap-2 px-3"
        >
          <DesktopTitleBarSlotTarget side="title" />
          <DesktopTitleBarSlotTarget side="right" />
        </header>
      )}
      <BotsContent
        key={accountId}
        connection={connection}
        selectedId={bot ?? null}
        onSelect={(id) =>
          void navigate({ to: "/", search: { bot: id ?? undefined } })
        }
      />
    </div>
  );
}

const rootRoute = createRootRoute();
const route = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: validateBotsSearch,
  component: Harness,
});
const router = createRouter({ routeTree: rootRoute.addChildren([route]) });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18next}>
        <TooltipProvider>
          <SidebarProvider defaultOpen>
            <DesktopTitleBarSlotProvider>
              <RouterProvider router={router} />
            </DesktopTitleBarSlotProvider>
          </SidebarProvider>
        </TooltipProvider>
      </I18nextProvider>
    </QueryClientProvider>
  </StrictMode>,
);
