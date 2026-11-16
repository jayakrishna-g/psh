import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { DockviewPanelApi } from 'dockview';

import type { NavigationTool } from './secondary-navigation-tools';
import { useDockviewPanelVisible } from './conversation-visibility';
type ContentTarget = { element: HTMLDivElement; api: DockviewPanelApi };
type NavigationContextValue = {
  targets: Partial<Record<NavigationTool, ContentTarget | null>>;
  attach: (tool: NavigationTool, element: HTMLDivElement | null, api: DockviewPanelApi) => void;
};
const NavigationContext = createContext<NavigationContextValue | null>(null);

/** The sidebar owns navigation and selection; workbench tabs provide content
 * outlets only after a document is opened. Queries retain a single owner. */
export function SecondaryNavigationProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [targets, setTargets] = useState<NavigationContextValue['targets']>({});
  const attach = useCallback<NavigationContextValue['attach']>(
    (tool, element, api) => {
      setTargets((current) => {
        const target = current[tool];
        if (!element) {
          // A disposed outlet must not clear a newer tab's registration.
          return target?.api === api ? { ...current, [tool]: null } : current;
        }
        return target?.element === element && target.api === api
          ? current : { ...current, [tool]: { element, api } };
      });
    },
    [],
  );
  const value = useMemo(
    () => ({ targets, attach }),
    [targets, attach],
  );
  return (
    <NavigationContext.Provider value={value}>
      {children}
    </NavigationContext.Provider>
  );
}

export function useSecondaryContentTarget(
  tool: NavigationTool,
): HTMLDivElement | null {
  return useContext(NavigationContext)!.targets[tool]?.element ?? null;
}

/** A hidden tab keeps its portal; only its read activity follows visibility. */
export function useSecondaryContentVisible(tool: NavigationTool): boolean {
  const api = useContext(NavigationContext)!.targets[tool]?.api;
  return useDockviewPanelVisible(api);
}

export function SecondaryContentOutlet({
  tool,
  api,
}: {
  tool: NavigationTool;
  api: DockviewPanelApi;
}) {
  const { attach } = useContext(NavigationContext)!;
  const ref = useCallback(
    (element: HTMLDivElement | null) => attach(tool, element, api),
    [attach, tool, api],
  );
  return (
    <div
      ref={ref}
      className="h-full min-h-0"
      data-secondary-content={tool}
    />
  );
}
