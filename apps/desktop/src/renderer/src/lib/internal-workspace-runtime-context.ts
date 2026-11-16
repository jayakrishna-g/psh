import { createContext } from 'react';

/** A Runtime-confirmed internal chat is not a project in the Space inventory. */
export type InternalWorkspaceRuntimeBinding = {
  workspaceId: string;
  runtimeUrl: string;
  accountId: string;
  spaceId: string;
  generation: number;
  isCurrent: () => boolean;
};

export const InternalWorkspaceRuntimeContext = createContext<InternalWorkspaceRuntimeBinding | null>(null);
