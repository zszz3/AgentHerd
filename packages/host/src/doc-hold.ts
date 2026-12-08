// Finished documents wait for the report of the task that may have written them (ADR 0108): the
// report shows a document its reply names, so the owner hears about it once. What no report
// named is told on its own once no task can report it any more.

import type { DocEntry } from "./api.ts";

/** How often held documents are looked at. */
export const DOC_HOLD_CHECK_MS = 1500;

export interface DocHoldOptions {
  /** Whether a task may still name a document in a report not sent yet (`Herd.busy`). */
  busy(): boolean;
  /** Tells the owner about documents on their own (the 「文档写好了」 line). */
  tell(docs: DocEntry[]): void;
  checkMs?: number;
}

export class DocHold {
  private readonly held = new Map<string, DocEntry>();
  private timer: NodeJS.Timeout | undefined;
  private readonly opts: DocHoldOptions;

  constructor(opts: DocHoldOptions) {
    this.opts = opts;
  }

  /** Documents agents just finished: told now when no task is busy, else held. */
  finished(docs: DocEntry[]): void {
    if (docs.length === 0) return;
    if (!this.opts.busy() && this.held.size === 0) {
      this.opts.tell(docs);
      return;
    }
    for (const doc of docs) this.held.set(doc.id, doc);
    this.watch();
  }

  /** A report showed these documents: they are not told apart. */
  shown(ids: readonly string[]): void {
    for (const id of ids) this.held.delete(id);
    if (this.held.size === 0) this.stop();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Idle at two looks in a row before telling, so the moment between a turn's end and its report
   * starting does not count as idle.
   */
  private watch(): void {
    if (this.timer !== undefined) return;
    let idle = 0;
    this.timer = setInterval(() => {
      idle = this.opts.busy() ? 0 : idle + 1;
      if (idle < 2) return;
      const docs = [...this.held.values()];
      this.held.clear();
      this.stop();
      if (docs.length > 0) this.opts.tell(docs);
    }, this.opts.checkMs ?? DOC_HOLD_CHECK_MS);
    this.timer.unref?.();
  }
}
