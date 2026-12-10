// 对外操作 on the task page (ADR 0115).

import type { OutsideActionView } from "@agentherd/host/api";
import { describe, expect, it } from "vitest";
import { outsideSummary, sortedOutside } from "../src/renderer/src/outside-actions";

const action = (id: string, state: OutsideActionView["state"], min: number): OutsideActionView => ({
  id,
  kind: "app",
  title: id,
  state,
  startedAt: new Date(Date.UTC(2026, 11, 8, 10, min)).toISOString(),
});

describe("对外操作 (ADR 0115)", () => {
  it("puts the unsure ones first, then the newest", () => {
    const list = [action("a", "done", 1), action("b", "unsure", 0), action("c", "failed", 2)];
    expect(sortedOutside(list).map((a) => a.id)).toEqual(["b", "c", "a"]);
  });

  it("says how many, and how many nobody saw end", () => {
    expect(outsideSummary([action("a", "done", 1)])).toBe("1 项");
    expect(outsideSummary([action("a", "done", 1), action("b", "unsure", 0)])).toBe(
      "2 项，1 项不确定",
    );
  });
});
