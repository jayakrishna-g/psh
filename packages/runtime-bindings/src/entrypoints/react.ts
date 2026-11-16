import {
  createContext,
  createElement,
  useContext,
  useMemo,
  type ReactNode,
} from 'react';

import {
  useRuntimeChat,
  useRuntimeHealth,
  useRuntimeWorkspaceChats,
  type RuntimeQueryProviderProps,
} from '../react-bindings/react-query.js';

export * from '../react-bindings/react-query.js';
export * from '../react-bindings/react-state.js';

export type RuntimeClientScope = {
  runtimeUrl: string | null;
  workspaceId: string | null;
  workspaceRoot: string | null;
  chatId: string | null;
  chatListCacheKey: string | null;
};

export type RuntimeClientProviderProps = Partial<RuntimeClientScope> & {
  children: ReactNode;
  value?: Partial<RuntimeClientScope> | null;
};

const emptyRuntimeClientScope: RuntimeClientScope = {
  runtimeUrl: null,
  workspaceId: null,
  workspaceRoot: null,
  chatId: null,
  chatListCacheKey: null,
};

const RuntimeClientScopeContext = createContext<RuntimeClientScope>(emptyRuntimeClientScope);

function normalizeRuntimeClientScope(value: Partial<RuntimeClientScope> | null | undefined): RuntimeClientScope {
  return {
    runtimeUrl: value?.runtimeUrl ?? null,
    workspaceId: value?.workspaceId ?? null,
    workspaceRoot: value?.workspaceRoot ?? null,
    chatId: value?.chatId ?? null,
    chatListCacheKey: value?.chatListCacheKey ?? null,
  };
}

function mergeRuntimeClientScope(
  parent: RuntimeClientScope,
  value: Partial<RuntimeClientScope> | null | undefined,
): RuntimeClientScope {
  return {
    runtimeUrl: value?.runtimeUrl ?? parent.runtimeUrl,
    workspaceId: value?.workspaceId ?? parent.workspaceId,
    workspaceRoot: value?.workspaceRoot ?? parent.workspaceRoot,
    chatId: value?.chatId ?? parent.chatId,
    chatListCacheKey: value?.chatListCacheKey ?? parent.chatListCacheKey,
  };
}

function mergeDefinedRuntimeClientScopeProps(
  value: Partial<RuntimeClientScope> | null | undefined,
  props: Partial<RuntimeClientScope>,
): Partial<RuntimeClientScope> {
  const merged: Partial<RuntimeClientScope> = { ...(value ?? {}) };
  if (props.runtimeUrl !== undefined) merged.runtimeUrl = props.runtimeUrl;
  if (props.workspaceId !== undefined) merged.workspaceId = props.workspaceId;
  if (props.workspaceRoot !== undefined) merged.workspaceRoot = props.workspaceRoot;
  if (props.chatId !== undefined) merged.chatId = props.chatId;
  if (props.chatListCacheKey !== undefined) merged.chatListCacheKey = props.chatListCacheKey;
  return merged;
}

export function RuntimeClientProvider({
  children,
  value,
  runtimeUrl,
  workspaceId,
  workspaceRoot,
  chatId,
  chatListCacheKey,
}: RuntimeClientProviderProps) {
  const parent = useContext(RuntimeClientScopeContext);
  const nextValue = useMemo(
    () =>
      mergeRuntimeClientScope(
        parent,
        mergeDefinedRuntimeClientScopeProps(value, {
          runtimeUrl,
          workspaceId,
          workspaceRoot,
          chatId,
          chatListCacheKey,
        }),
      ),
    [
      parent,
      value,
      runtimeUrl,
      workspaceId,
      workspaceRoot,
      chatId,
      chatListCacheKey,
    ],
  );
  return createElement(RuntimeClientScopeContext.Provider, { value: nextValue }, children);
}

export function useRuntimeClientScope(): RuntimeClientScope {
  return normalizeRuntimeClientScope(useContext(RuntimeClientScopeContext));
}

export function useRuntimeClientHealth() {
  const { runtimeUrl } = useRuntimeClientScope();
  return useRuntimeHealth(runtimeUrl);
}

export function useRuntimeClientWorkspaceChats(
  options: Partial<Parameters<typeof useRuntimeWorkspaceChats>[0]> = {},
) {
  const scope = useRuntimeClientScope();
  const cacheKey =
    options.cacheKey ??
    scope.chatListCacheKey ??
    scope.workspaceId ??
    scope.workspaceRoot ??
    'default';
  return useRuntimeWorkspaceChats({
    ...options,
    runtimeUrl: options.runtimeUrl ?? scope.runtimeUrl,
    workspaceId: options.workspaceId ?? scope.workspaceId,
    cacheKey,
  });
}

export function useRuntimeClientChat(
  runtimeUrl?: string | null,
  workspaceId?: string | null,
  chatId?: string | null,
) {
  const scope = useRuntimeClientScope();
  return useRuntimeChat(
    runtimeUrl ?? scope.runtimeUrl,
    workspaceId ?? scope.workspaceId,
    chatId ?? scope.chatId,
  );
}

export type { RuntimeQueryProviderProps };
