/**
 * Incremental file tail for runtime.log (detach-mode Python writes stdio here).
 *
 * Uses fs.watchFile with a 500ms interval — works reliably across macOS APFS,
 * Linux, and Windows, unlike fs.watch which can miss events on macOS when the
 * file is written by another process.
 *
 * On each change, reads from the last known offset to the new size, splits on
 * newlines, and emits completed lines. Handles truncation (size < offset) by
 * resetting the offset to 0.
 */

import { createReadStream, promises as fsp, unwatchFile, watchFile } from 'node:fs';

type LineListener = (line: string) => void;

export class RuntimeLogTail {
  private path: string | null = null;
  private offset = 0;
  private carry = '';
  private reading = false;
  private pendingReread = false;
  private readonly listeners: Set<LineListener> = new Set();

  async start(path: string): Promise<void> {
    if (this.path === path) return;
    this.stop();
    this.path = path;
    try {
      const stat = await fsp.stat(path);
      // Seed from end of file so we don't replay old logs on startup.
      this.offset = stat.size;
    } catch {
      this.offset = 0;
    }
    this.carry = '';
    watchFile(path, { interval: 500 }, (curr, prev) => {
      if (curr.size === prev.size && curr.mtimeMs === prev.mtimeMs) return;
      void this.readAppended();
    });
  }

  stop(): void {
    if (this.path) {
      try {
        unwatchFile(this.path);
      } catch {
        // ignore
      }
    }
    this.path = null;
    this.offset = 0;
    this.carry = '';
  }

  onLine(cb: LineListener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private async readAppended(): Promise<void> {
    if (!this.path) return;
    if (this.reading) {
      this.pendingReread = true;
      return;
    }
    this.reading = true;
    try {
      let size = 0;
      try {
        size = (await fsp.stat(this.path)).size;
      } catch {
        return;
      }
      if (size < this.offset) {
        // Truncated or rotated — start from the beginning.
        this.offset = 0;
        this.carry = '';
      }
      if (size === this.offset) return;
      const stream = createReadStream(this.path, {
        start: this.offset,
        end: size - 1,
        encoding: 'utf-8',
      });
      for await (const chunk of stream) {
        this.carry += chunk;
        let idx = this.carry.indexOf('\n');
        while (idx !== -1) {
          const line = this.carry.slice(0, idx).replace(/\r$/, '');
          this.carry = this.carry.slice(idx + 1);
          if (line.length > 0) this.emit(line);
          idx = this.carry.indexOf('\n');
        }
      }
      this.offset = size;
    } finally {
      this.reading = false;
      if (this.pendingReread) {
        this.pendingReread = false;
        void this.readAppended();
      }
    }
  }

  private emit(line: string): void {
    for (const listener of this.listeners) {
      try {
        listener(line);
      } catch {
        // ignore listener errors
      }
    }
  }
}
