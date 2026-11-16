import { create } from 'zustand';

export type McpAppTarget = {
  resourceUri: string;
  serverAlias: string;
  toolName: string;
  toolArgs?: string;
  toolOutput?: string;
  isError?: boolean;
};

export type McpAppPanelTarget = McpAppTarget & {
  openSequence: number;
};

type McpAppPanelState = {
  nextOpenSequence: number;
  targetsByChatId: Record<string, McpAppPanelTarget | undefined>;
  setTarget: (chatId: string, target: McpAppTarget) => void;
  clearTarget: (chatId: string) => void;
};

export const useMcpAppPanelStore = create<McpAppPanelState>((set) => ({
  nextOpenSequence: 1,
  targetsByChatId: {},
  setTarget: (chatId, target) =>
    set((state) => ({
      nextOpenSequence: state.nextOpenSequence + 1,
      targetsByChatId: {
        ...state.targetsByChatId,
        [chatId]: {
          ...target,
          openSequence: state.nextOpenSequence,
        },
      },
    })),
  clearTarget: (chatId) =>
    set((state) => {
      if (!(chatId in state.targetsByChatId)) return state;
      const next = { ...state.targetsByChatId };
      delete next[chatId];
      return { targetsByChatId: next };
    }),
}));
