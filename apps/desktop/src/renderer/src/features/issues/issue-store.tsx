import React, { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { AppIssue, AppIssueEvent, AppIssueInput } from '@shared/app-issues';
import { isBlockingIssue } from '@shared/app-issues';
import { getElectronAPI } from '@/lib/rpc';

type Listener = () => void;

class RendererIssueStore {
  private issues: AppIssue[] = [];
  // Flips true once the initial `listAppIssues()` snapshot has been applied.
  // Lets consumers tell the surviving-main-process backlog (replayed on a
  // renderer reload) apart from issues that arrive live afterward.
  private hydrated = false;
  private readonly listeners = new Set<Listener>();

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = () => this.issues;

  isHydrated = () => this.hydrated;

  setIssues(issues: AppIssue[]): void {
    this.issues = issues;
    this.hydrated = true;
    this.emit();
  }

  apply(event: AppIssueEvent): void {
    const next = applyIssueEvent(this.issues, event);
    // Every surface reads this list: an event that changes nothing (the same
    // issue raised again, a dismissal of one already gone) must not re-render them.
    if (next === this.issues) return;
    this.issues = next;
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

/** The list after an event, or the same list when the event changes nothing. */
export function applyIssueEvent(issues: AppIssue[], event: AppIssueEvent): AppIssue[] {
  if (event.type === 'added') {
    const [first] = issues;
    if (first && isSameIssue(first, event.issue) && JSON.stringify(first) === JSON.stringify(event.issue)
      && !issues.slice(1).some((issue) => isSameIssue(issue, event.issue))) return issues;
    return [event.issue, ...issues.filter((issue) => !isSameIssue(issue, event.issue))];
  }
  if (event.type === 'dismissed') {
    return issues.some((issue) => issue.id === event.id) ? issues.filter((issue) => issue.id !== event.id) : issues;
  }
  if (event.type === 'cleared') return issues.length === 0 ? issues : [];
  return issues;
}

function isSameIssue(left: AppIssue, right: AppIssue): boolean {
  return left.id === right.id || (
    Boolean(left.dedupeKey)
    && left.dedupeKey === right.dedupeKey
  );
}

const issueStore = new RendererIssueStore();
const IssueContext = createContext(issueStore);

export function IssueStoreProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    let disposed = false;
    void getElectronAPI().listAppIssues().then((issues) => {
      if (!disposed) issueStore.setIssues(issues);
    }).catch(() => undefined);
    const dispose = getElectronAPI().onAppIssue((event) => issueStore.apply(event));
    return () => {
      disposed = true;
      dispose();
    };
  }, []);

  return <IssueContext.Provider value={issueStore}>{children}</IssueContext.Provider>;
}

export function useIssues(): AppIssue[] {
  const store = useContext(IssueContext);
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
}

/** True once the initial issue snapshot has loaded from the main process. */
export function useIssuesHydrated(): boolean {
  const store = useContext(IssueContext);
  return useSyncExternalStore(store.subscribe, store.isHydrated, store.isHydrated);
}

export function useBlockingIssue(): AppIssue | null {
  const issues = useIssues();
  return useMemo(() => issues.find(isBlockingIssue) ?? null, [issues]);
}

export async function reportIssue(input: AppIssueInput): Promise<void> {
  await getElectronAPI().reportAppIssue(input).catch(() => undefined);
}

export async function dismissIssue(id: string): Promise<void> {
  await getElectronAPI().dismissAppIssue(id).catch(() => undefined);
}
