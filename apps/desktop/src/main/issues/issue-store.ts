import {
  createAppIssue,
  type AppIssue,
  type AppIssueEvent,
  type AppIssueInput,
} from '../../shared/app-issues.js';

export type IssueStoreListener = (event: AppIssueEvent, issues: AppIssue[]) => void;

export class IssueStore {
  private readonly maxIssues: number;
  private readonly listeners = new Set<IssueStoreListener>();
  private issues: AppIssue[] = [];

  constructor(maxIssues = 100) {
    this.maxIssues = maxIssues;
  }

  add(input: AppIssueInput): AppIssue {
    const issue = createAppIssue(input);
    this.issues = [issue, ...this.issues.filter((item) => !isSameIssue(item, issue))].slice(0, this.maxIssues);
    this.emit({ type: 'added', issue });
    return issue;
  }

  list(): AppIssue[] {
    return [...this.issues];
  }

  dismiss(id: string): boolean {
    const before = this.issues.length;
    this.issues = this.issues.filter((issue) => issue.id !== id);
    if (this.issues.length === before) return false;
    this.emit({ type: 'dismissed', id });
    return true;
  }

  dismissMatching(predicate: (issue: AppIssue) => boolean): number {
    const removed = this.issues.filter(predicate);
    if (removed.length === 0) return 0;
    const removedIds = new Set(removed.map((issue) => issue.id));
    this.issues = this.issues.filter((issue) => !removedIds.has(issue.id));
    for (const issue of removed) {
      this.emit({ type: 'dismissed', id: issue.id });
    }
    return removed.length;
  }

  clear(): void {
    if (this.issues.length === 0) return;
    this.issues = [];
    this.emit({ type: 'cleared' });
  }

  subscribe(listener: IssueStoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: AppIssueEvent): void {
    const snapshot = this.list();
    for (const listener of this.listeners) {
      listener(event, snapshot);
    }
  }
}

function isSameIssue(left: AppIssue, right: AppIssue): boolean {
  return left.id === right.id || (
    Boolean(left.dedupeKey)
    && left.dedupeKey === right.dedupeKey
  );
}
