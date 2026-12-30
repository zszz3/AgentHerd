import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CORE_TEXTS } from "../../src/texts.ts";
import { conflictProject } from "../conflict-project.ts";
import { isOpenItem, ONE_PERMISSION, setup } from "./approval-fixture.ts";

const T = CORE_TEXTS.en;

describe("E2E-TASK-CONFLICT-DIRECTORY (#349)", () => {
  it.each(["delete", "rewrite"])(
    "keeps the new directory when the owner taps a conflict for one file (%s)",
    async (operation) => {
      const { project, state } = conflictProject();
      const before = state();
      const { herd, channel, store } = await setup(ONE_PERMISSION("deny"));
      const { taskId, turn } = await herd.startTask("mock", project, "Edit the docs");
      // Hold the turn open while the task and the owner edit their own copies.
      const { view } = await channel.waitFor(isOpenItem);
      const copy = store.task(taskId)?.workspace?.root;
      if (view.kind !== "item" || !copy) throw new Error("missing task copy or permission card");
      if (operation === "delete") rmSync(join(copy, "docs"));
      else writeFileSync(join(copy, "docs"), "draft\n");
      const docs = join(project, "docs");
      writeFileSync(docs, "owner\n");
      await channel.tap(view.itemId, "deny");
      await turn;
      const notice = channel
        .ofKind("text")
        .find((m) => m.view.text === T.workspaceConflict(["docs"]));
      const button = notice?.view.options?.find((o) => o.label === T.useTaskVersion);
      if (!notice?.view.target || !button) throw new Error("missing conflict choice");

      rmSync(docs);
      mkdirSync(docs);
      writeFileSync(join(docs, "usage.md"), "new\n");
      await channel.tap(notice.view.target, button.action);
      expect(readFileSync(join(docs, "usage.md"), "utf8")).toBe("new\n");
      expect(state()).toEqual(before);
      const messages = channel.ofKind("text").map((m) => m.view.text);
      expect(messages).not.toContain(T.tookTaskVersion(["docs"]));
      expect(store.auditRows("workspace.took-task")).toEqual([]);
      expect(messages).toContain(T.workspaceSyncFailed(T.workspacePathsChanged));
    },
    60_000,
  );
});
