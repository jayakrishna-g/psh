import type {
  TrayActivitySummary,
  TrayChatActivityItem,
} from "../../shared/runtime-host-types.js";

export type RuntimeTaskActivity = Pick<
  TrayActivitySummary,
  "running" | "waitingForInput"
>;
export type RuntimeTaskObservation = {
  userId: string | null;
  tasks: RuntimeTaskActivity | null;
};
export type RuntimeActivityObservation = RuntimeTaskObservation & {
  active: boolean | null;
};

type RuntimeActivityReaderDeps = {
  getUserId: () => string | null;
  getRuntimeUrls: () => string[];
  isStopped: () => boolean;
  onUserChanged: (listener: () => void) => () => void;
  fetchActivity: (url: string) => Promise<unknown>;
};

/** No timer, new connection or durable state: invoked by the existing native poll. */
export class RuntimeActivityReader {
  private generation = 0;
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: RuntimeActivityReaderDeps) {
    // Identity equality alone cannot detect A -> B -> A while a request waits.
    this.unsubscribe = deps.onUserChanged(() => {
      this.generation++;
    });
  }

  async read(): Promise<RuntimeActivityObservation | null> {
    if (this.disposed || this.deps.isStopped()) return null;
    const generation = ++this.generation;
    const userId = this.deps.getUserId();
    const urls = [...this.deps.getRuntimeUrls()];
    const snapshots = await Promise.all(
      urls.map(async (url) => {
        try {
          return await this.deps.fetchActivity(url);
        } catch {
          return null;
        }
      }),
    );
    const currentUrls = this.deps.getRuntimeUrls();
    if (
      this.disposed ||
      this.deps.isStopped() ||
      generation !== this.generation ||
      userId !== this.deps.getUserId() ||
      urls.length !== currentUrls.length ||
      !urls.every((url) => currentUrls.includes(url))
    )
      return null;
    const tasks = projectRuntimeTaskActivity(snapshots);
    const active = snapshots.some(
      (snapshot) =>
        snapshot &&
        typeof snapshot === "object" &&
        (snapshot as { active?: unknown }).active === true,
    );
    return { userId, tasks, active: active ? true : tasks ? false : null };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.unsubscribe();
  }
}

export function projectRuntimeTaskActivity(
  snapshots: readonly unknown[],
): RuntimeTaskActivity | null {
  const running = new Map<string, TrayChatActivityItem>();
  const waiting = new Map<string, TrayChatActivityItem>();
  for (const snapshot of snapshots) {
    if (!snapshot || typeof snapshot !== "object") return null;
    const source = snapshot as Record<string, unknown>;
    for (const [property, rows] of [
      ["running_chats", running],
      ["waiting_for_input_chats", waiting],
    ] as const) {
      const group = source[property];
      if (!Array.isArray(group) || group.length > 500) return null;
      for (const row of group) {
        if (
          !row ||
          typeof row.chat_id !== "string" ||
          !row.chat_id.trim() ||
          row.chat_id.length > 512 ||
          (row.workspace_id !== undefined &&
            row.workspace_id !== null &&
            (typeof row.workspace_id !== "string" ||
              !row.workspace_id.trim() ||
              row.workspace_id.length > 512)) ||
          (row.title !== undefined &&
            row.title !== null &&
            (typeof row.title !== "string" || row.title.length > 2000))
        )
          return null;
        rows.set(`${row.workspace_id ?? ""}\u001f${row.chat_id}`, {
          chatId: row.chat_id,
          workspaceId: row.workspace_id ?? null,
          title: row.title ?? null,
        });
      }
    }
  }
  return {
    running: [...running.values()],
    waitingForInput: [...waiting.values()],
  };
}
