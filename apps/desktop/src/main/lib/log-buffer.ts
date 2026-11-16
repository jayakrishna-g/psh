/**
 * Ring buffer for runtime daemon log lines.
 *
 * Two feeders (reload-mode stdio pipe, detach-mode file tail) append into a
 * single buffer; the Developer page's Logs tab reads a snapshot via the
 * existing `get-debug-info` IPC poll.
 */

export type RuntimeLogEntry = {
  ts: number;
  stream: 'stdout' | 'stderr' | 'file';
  text: string;
};

const MAX_ENTRIES = 1000;
const DEFAULT_SNAPSHOT_LIMIT = 500;

export class RuntimeLogBuffer {
  private readonly entries: RuntimeLogEntry[] = [];
  private readonly max: number;

  constructor(max: number = MAX_ENTRIES) {
    this.max = max;
  }

  append(entry: RuntimeLogEntry): void {
    this.entries.push(entry);
    const overflow = this.entries.length - this.max;
    if (overflow > 0) {
      this.entries.splice(0, overflow);
    }
  }

  snapshot(limit: number = DEFAULT_SNAPSHOT_LIMIT): RuntimeLogEntry[] {
    if (limit >= this.entries.length) {
      return [...this.entries];
    }
    return this.entries.slice(this.entries.length - limit);
  }

  clear(): void {
    this.entries.length = 0;
  }

  size(): number {
    return this.entries.length;
  }
}
