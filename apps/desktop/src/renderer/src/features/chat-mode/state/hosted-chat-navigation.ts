import { create } from 'zustand';

function normalizeHostedPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed === '/') return '/chat/new';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

type HostedChatNavigationState = {
  currentPath: string;
  targetPath: string;
  targetRevision: number;
  canGoBack: boolean;
  canGoForward: boolean;
  backRevision: number;
  forwardRevision: number;
  navigateHostedPath: (path: string) => void;
  setCurrentHostedPath: (path: string) => void;
  setBrowserHistoryState: (state: { canGoBack: boolean; canGoForward: boolean }) => void;
  requestBrowserBack: () => void;
  requestBrowserForward: () => void;
};

export const useHostedChatNavigationStore = create<HostedChatNavigationState>((set) => ({
  currentPath: '/chat/new',
  targetPath: '/chat/new',
  targetRevision: 0,
  canGoBack: false,
  canGoForward: false,
  backRevision: 0,
  forwardRevision: 0,
  navigateHostedPath: (path) => {
    const next = normalizeHostedPath(path);
    set((state) => ({
      currentPath: next,
      targetPath: next,
      targetRevision: state.targetRevision + 1,
    }));
  },
  setCurrentHostedPath: (path) => {
    set({ currentPath: normalizeHostedPath(path) });
  },
  setBrowserHistoryState: (historyState) => {
    set(historyState);
  },
  requestBrowserBack: () => {
    set((state) => ({ backRevision: state.backRevision + 1 }));
  },
  requestBrowserForward: () => {
    set((state) => ({ forwardRevision: state.forwardRevision + 1 }));
  },
}));
