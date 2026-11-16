export {};

declare global {
  interface Window {
    botsOpenedCardUrls: string[];
    botsUnsafeCard?: boolean;
    botsTest: {
      setDark: (dark: boolean) => void;
      setSidebarOpen: (open: boolean) => void;
      setAccount: (account: string) => void;
      setConnected: (connected: boolean) => void;
      messagesFetching: () => number;
      liveImages: () => number;
    };
    botComposerTest: {
      setDark: (dark: boolean) => void;
      setAvailable: (available: boolean) => void;
      text: () => string | undefined;
      clear: () => void;
    };
  }
}
