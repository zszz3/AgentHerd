import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocEntry } from "../src/api.ts";
import { DocHold } from "../src/doc-hold.ts";

const doc = (id: string): DocEntry => ({ id, title: id }) as DocEntry;

describe("DocHold (ADR 0108)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("tells at once when no task is busy", () => {
    const told: string[] = [];
    const hold = new DocHold({ busy: () => false, tell: (d) => told.push(...d.map((x) => x.id)) });
    hold.finished([doc("a")]);
    expect(told).toEqual(["a"]);
    hold.stop();
  });

  it("holds while busy, drops what a report showed, tells the rest after two idle looks", () => {
    vi.useFakeTimers();
    let busy = true;
    const told: string[] = [];
    const hold = new DocHold({
      busy: () => busy,
      tell: (d) => told.push(...d.map((x) => x.id)),
      checkMs: 100,
    });
    hold.finished([doc("a"), doc("b")]);
    vi.advanceTimersByTime(500);
    expect(told).toEqual([]);
    hold.shown(["a"]);
    busy = false;
    vi.advanceTimersByTime(100);
    expect(told).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(told).toEqual(["b"]);
    vi.advanceTimersByTime(1000);
    expect(told).toEqual(["b"]);
    hold.stop();
  });

  it("tells nothing when every held document was shown on a report", () => {
    vi.useFakeTimers();
    let busy = true;
    const told: string[] = [];
    const hold = new DocHold({
      busy: () => busy,
      tell: (d) => told.push(...d.map((x) => x.id)),
      checkMs: 100,
    });
    hold.finished([doc("a")]);
    hold.shown(["a"]);
    busy = false;
    vi.advanceTimersByTime(1000);
    expect(told).toEqual([]);
  });
});
