import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DocEntry } from "../src/api.ts";
import {
  DOCS_CHECK_TOOL,
  Docs,
  docMeta,
  docProblems,
  docReadyText,
  safeName,
  splitDoc,
} from "../src/docs.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(): { docs: Docs; home: string; pinned: string[] } {
  const home = mkdtempSync(join(tmpdir(), "ah-docs-"));
  dirs.push(home);
  const state = { pinned: [] as string[] };
  const docs = new Docs({
    home,
    pinned: () => state.pinned,
    setPinned: (ids) => {
      state.pinned = ids;
    },
    now: () => new Date(2026, 10, 30, 16, 5),
  });
  return {
    docs,
    home,
    get pinned() {
      return state.pinned;
    },
  };
}

const log = (root: string): string[] =>
  execFileSync("git", ["log", "--format=%s"], { cwd: root, encoding: "utf8" }).trim().split("\n");

describe("documents (ADR 0108)", () => {
  it("reads the YAML, or takes the first heading as the title", () => {
    const yaml = splitDoc(
      "---\ntitle: 清单\nsummary: 结论\ntags: [a, b]\nstatus: draft\n---\n\n正文",
    );
    expect(docMeta(yaml.meta, yaml.body, "x").meta).toEqual({
      title: "清单",
      summary: "结论",
      tags: ["a", "b"],
      status: "draft",
    });
    const plain = splitDoc("# 标题\n\n正文");
    expect(docMeta(plain.meta, plain.body, "x")).toEqual({
      meta: { title: "标题", tags: [] },
      body: "正文",
    });
    expect(splitDoc("---\ntitle: [\n---\n").problem).toMatch(/开头的 YAML 读不出来/);
    expect(safeName(" a/b:c? ")).toBe("a b c");
  });

  it("names what an agent has to fix, with line numbers", () => {
    const base = mkdtempSync(join(tmpdir(), "ah-doc-base-"));
    dirs.push(base);
    mkdirSync(join(base, "images"));
    writeFileSync(join(base, "images", "ok.png"), "x");
    const text = [
      "---",
      "title: t",
      "---",
      "![有](./images/ok.png) ![没有](./images/gone.png) [网页](https://x.com)",
      "```svg",
      "<g/>",
      "```",
      "```herd-ui",
      "{bad",
      "```",
      "```html",
    ].join("\n");
    const problems = docProblems(text, base);
    expect(problems.map((p) => [p.line, p.text.split("：")[0]])).toEqual([
      [4, "图片找不到"],
      [5, "svg 块里没有 <svg> 元素"],
      [8, "herd-ui 块"],
      [11, "这里开始的 ``` 代码块没有收尾"],
    ]);
    expect(docProblems("# 好\n\n正文", base)).toEqual([]);
  });

  it("keeps folders, articles and pins, and commits every change", () => {
    const s = setup();
    s.docs.start();
    s.docs.stop();
    const folder = s.docs.createFolder("", "PI-Desktop");
    const id = s.docs.createDoc(folder, "Issue 清单");
    expect(id).toBe("PI-Desktop/Issue 清单");
    const file = join(s.home, "docs", "PI-Desktop", "Issue 清单", "index.md");
    expect(readFileSync(file, "utf8")).toContain("title: Issue 清单");
    writeFileSync(join(s.home, "docs", "notes.md"), "# 随手记\n\n内容");

    let tree = s.docs.tree();
    expect(tree.folders).toEqual([{ path: "PI-Desktop", name: "PI-Desktop", count: 1 }]);
    expect(tree.docs.map((d) => [d.id, d.title]).sort()).toEqual([
      ["PI-Desktop/Issue 清单", "Issue 清单"],
      ["notes.md", "随手记"],
    ]);

    s.docs.pin(id, true);
    const renamed = s.docs.rename(id, "可以做的 issue");
    expect(renamed).toBe("PI-Desktop/可以做的 issue");
    expect(s.pinned).toEqual([renamed]);
    const moved = s.docs.move(renamed, "");
    expect(moved).toBe("可以做的 issue");
    expect(s.pinned).toEqual([moved]);

    const view = s.docs.doc(moved);
    expect(view.title).toBe("可以做的 issue");
    expect(view.by).toBe("你");
    expect(view.created).toBe("2026-11-30 16:05");
    expect(view.versions).toBeGreaterThan(0);

    s.docs.remove(moved);
    expect(s.pinned).toEqual([]);
    tree = s.docs.tree();
    expect(tree.docs.map((d) => d.id)).toEqual(["notes.md"]);
    expect(tree.versioned).toBe(true);
    expect(log(join(s.home, "docs"))).toContain("删除「可以做的 issue」");
    expect(() => s.docs.doc("../secret")).toThrow(/not inside the docs folder/);
  });

  it("checks an article for a task through DOCS_CHECK, only inside the folder", async () => {
    const s = setup();
    s.docs.start();
    s.docs.stop();
    const dir = join(s.home, "docs", "a");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.md"), "# A\n\n![x](./nope.png)\n");
    const tools = s.docs.tools();
    expect((await tools.list()).map((t) => t.name)).toEqual([DOCS_CHECK_TOOL]);
    expect((await tools.describe([DOCS_CHECK_TOOL])).get(DOCS_CHECK_TOOL)?.hints?.readOnly).toBe(
      true,
    );
    const reply = (await tools.call(DOCS_CHECK_TOOL, { path: join(dir, "index.md") })) as {
      content: { text: string }[];
    };
    expect(reply.content[0]?.text).toBe("line 3: 图片找不到：./nope.png");
    await expect(tools.call(DOCS_CHECK_TOOL, { path: "/etc/hosts" })).rejects.toThrow(/not inside/);
    expect(s.docs.note()).toContain(DOCS_CHECK_TOOL);
    // Agents are not asked who wrote it (they guessed the owner's name or a wrong model), nor
    // when: the page shows only when the file last changed.
    expect(s.docs.note()).not.toMatch(/\bby\b|\bagent,|created/);
    expect(existsSync(join(s.home, "docs", ".git"))).toBe(true);
  });

  it("tells once when an agent finishes an article, not for drafts or the owner's own changes", () => {
    const home = mkdtempSync(join(tmpdir(), "ah-docs-"));
    dirs.push(home);
    const told: string[] = [];
    const root = join(home, "docs");
    mkdirSync(join(root, "旧的"), { recursive: true });
    writeFileSync(join(root, "旧的", "index.md"), "---\ntitle: 旧的\nby: 主管\n---\n正文");
    const docs = new Docs({
      home,
      pinned: () => [],
      setPinned: () => undefined,
      finished: (list) => told.push(...list.map((d) => d.title)),
    });
    docs.start();
    try {
      const dir = join(root, "调研", "新文章");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "index.md"),
        "---\ntitle: 新文章\nby: 主管\nstatus: draft\n---\n还在写",
      );
      docs.tellFinished();
      expect(told).toEqual([]);
      writeFileSync(
        join(dir, "index.md"),
        "---\ntitle: 新文章\nby: 主管\nsummary: 结论在这\n---\n写完了",
      );
      docs.tellFinished();
      docs.tellFinished();
      expect(told).toEqual(["新文章"]);
      const id = docs.createDoc("", "我自己的");
      docs.rename("调研/新文章", "改个名");
      docs.tellFinished();
      expect(told).toEqual(["新文章"]);
      expect(docs.pathOf(id)).toBe(join(root, "我自己的", "index.md"));
    } finally {
      docs.stop();
    }
    const entry: DocEntry = {
      id: "a",
      folder: "",
      title: "清单",
      summary: "结论",
      updated: "",
      draft: false,
      pinned: false,
    };
    const text = docReadyText(entry, "/x/a/index.md");
    expect(text).toContain("📄 文档写好了：「清单」");
    expect(text).toContain("结论");
    expect(text).toContain('"type":"file","path":"/x/a/index.md"');
  });

  it("finds the finished articles a task's reply names, and then does not tell them apart", () => {
    const home = mkdtempSync(join(tmpdir(), "ah-docs-"));
    dirs.push(home);
    const told: string[] = [];
    const root = join(home, "docs");
    const docs = new Docs({
      home,
      pinned: () => [],
      setPinned: () => undefined,
      finished: (list) => told.push(...list.map((d) => d.title)),
    });
    docs.start();
    try {
      for (const [id, status] of [
        ["AI/构建常驻型智能体", ""],
        ["AI/构建", ""],
        ["AI/草稿", "status: draft\n"],
      ] as const) {
        mkdirSync(join(root, id), { recursive: true });
        const title = id.split("/")[1];
        writeFileSync(
          join(root, id, "index.md"),
          `---\ntitle: ${title}\nby: 主管\n${status}---\n正文`,
        );
      }
      writeFileSync(join(root, "notes.md"), "---\ntitle: 随手记\nby: 主管\n---\n正文");
      // `~` is the user's home (the parent of AgentHerd's home); the folder alone counts too.
      const tilde = `~/${basename(home)}/docs`;
      const reply = [
        `译好了，写进了文档库：\`${tilde}/AI/构建常驻型智能体/index.md\`。`,
        `草稿在 ${root}/AI/草稿，笔记在 ${root}/notes.md。`,
      ].join("\n");
      expect(
        docs
          .named(reply)
          .map((d) => d.id)
          .sort(),
      ).toEqual(["AI/构建常驻型智能体", "notes.md"]);
      expect(docs.named(`${root}/AI/构建/index.md`).map((d) => d.id)).toEqual(["AI/构建"]);
      // Windows paths, written with `\`.
      expect(docs.named(join(root, "AI", "构建").replaceAll("/", "\\")).map((d) => d.id)).toEqual([
        "AI/构建",
      ]);
      expect(docs.named("没有路径")).toEqual([]);
      // What a report showed is not told again; the draft, once finished, still is.
      docs.tellFinished();
      expect(told).toEqual([]);
      writeFileSync(join(root, "AI/草稿", "index.md"), "---\ntitle: 草稿\nby: 主管\n---\n写完了");
      docs.tellFinished();
      expect(told).toEqual(["草稿"]);
    } finally {
      docs.stop();
    }
  });

  it("saves the owner's edits, keeps the rest of the YAML, and refuses when the file changed", () => {
    const { docs, home } = setup();
    const root = join(home, "docs");
    docs.start();
    try {
      mkdirSync(join(root, "a"), { recursive: true });
      writeFileSync(
        join(root, "a", "index.md"),
        "---\ntitle: 旧标题\nby: 主管\ntags: [x]\n---\n\n旧正文\n",
      );
      const before = docs.doc("a");
      const saved = docs.save("a", {
        title: "新标题",
        summary: "新结论",
        body: "## 一\n\n新正文\n\n\n",
        since: before.updated,
      });
      expect(saved.title).toBe("新标题");
      expect(saved.summary).toBe("新结论");
      expect(saved.meta.tags).toEqual(["x"]);
      expect(saved.by).toBe("主管");
      const text = readFileSync(join(root, "a", "index.md"), "utf8");
      expect(text.endsWith("## 一\n\n新正文\n")).toBe(true);
      // The page saves as the owner types: the commit waits until they pause.
      // (The new folder may have no commit yet, and then `git log` fails.)
      const latest = (): string | undefined => {
        try {
          return log(root)[0];
        } catch {
          return undefined;
        }
      };
      expect(latest()).not.toBe("编辑「新标题」");
      expect(() =>
        docs.save("a", { title: "x", summary: "", body: "y", since: before.updated }),
      ).toThrow(/被改过了/);
      const cleared = docs.save("a", {
        title: "新标题",
        summary: " ",
        body: "y",
        since: saved.updated,
      });
      expect(cleared.summary).toBeUndefined();
      expect(() =>
        docs.save("a", { title: " ", summary: "", body: "y", since: cleared.updated }),
      ).toThrow(/标题不能是空的/);
      // Both saves are one version, committed when the edits settle (here: on stop).
      docs.stop();
      expect(log(root).filter((m) => m === "编辑「新标题」")).toHaveLength(1);
      expect(log(root)[0]).toBe("编辑「新标题」");
    } finally {
      docs.stop();
    }
  });
});
