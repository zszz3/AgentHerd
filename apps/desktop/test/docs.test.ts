import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { docArticle, docHtml, docIdOf, docPicture, insideDocs } from "../src/main/docs-files";
import { sampleDocs } from "../src/renderer/src/dev-fixtures";
import {
  DOCS_MAIN_MIN,
  DOCS_SIDE_DEFAULT,
  DOCS_SIDE_MAX,
  DOCS_SIDE_MIN,
  docTarget,
  embedHtml,
  fitDocsSide,
  foldersOf,
  libraryTree,
  pictureSource,
  searchDocs,
  slug,
  whenText,
} from "../src/renderer/src/docs";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function linkOutside(home: string, dir: string, name: string, data: string | Buffer) {
  const outside = join(home, "outside");
  mkdirSync(outside);
  const file = join(outside, name);
  writeFileSync(file, data);
  // Windows can create a directory junction without Developer Mode or administrator rights.
  const link = join(dir, "link");
  const windows = process.platform === "win32";
  const linked = windows ? join(link, name) : join(dir, name);
  if (windows) symlinkSync(outside, link, "junction");
  else symlinkSync(file, linked);
  expect(realpathSync(linked)).toBe(realpathSync(file));
  return { file, linked };
}

describe("the 文档 page (ADR 0108)", () => {
  it("draws the library as nested folders with counts", () => {
    const top = libraryTree(sampleDocs());
    expect(top.docs.map((d) => d.title)).toEqual(["随手记"]);
    expect(top.folders.map((f) => [f.name, f.total])).toEqual([
      ["调研", 2],
      ["PI-Desktop", 2],
    ]);
    const research = top.folders[0];
    expect(research?.folders.map((f) => f.path)).toEqual(["调研/桌宠"]);
    expect(top.total).toBe(5);
    expect(foldersOf("调研/桌宠/别人的桌宠")).toEqual(["调研", "调研/桌宠"]);
    expect(searchDocs(sampleDocs().docs, "docmost").map((d) => d.title)).toEqual([
      "文档编辑器对比",
    ]);
    expect(searchDocs(sampleDocs().docs, "  ")).toEqual([]);
  });

  it("knows where a link or picture in an article points", () => {
    const root = "/u/.agentherd/docs";
    const base = `${root}/PI-Desktop/清单`;
    expect(docTarget("https://github.com/x", base, root)).toEqual({
      kind: "web",
      url: "https://github.com/x",
    });
    expect(docTarget("../复盘/index.md", base, root)).toEqual({
      kind: "doc",
      id: "PI-Desktop/复盘",
    });
    expect(docTarget("../../随手记.md", base, root)).toEqual({ kind: "doc", id: "随手记.md" });
    expect(docTarget("./images/a%20b.png", base, root)).toEqual({
      kind: "file",
      path: `${base}/images/a b.png`,
    });
    expect(docTarget("#先做这两个", base, root)).toEqual({ kind: "anchor", id: "先做这两个" });
    expect(docTarget("javascript:alert(1)", base, root)).toBeUndefined();
    expect(slug("先做 这两个!")).toBe("先做-这两个");
  });

  it("gives a picture's menu the file beside the article or the web address", () => {
    const root = "/u/.agentherd/docs";
    const base = `${root}/AI-Agent/野心`;
    expect(pictureSource("./images/img03.jpg", base, root)).toEqual({
      kind: "file",
      path: `${base}/images/img03.jpg`,
    });
    expect(pictureSource("https://x.com/a.png", base, root)).toEqual({
      kind: "web",
      url: "https://x.com/a.png",
    });
    // No address to show or copy for data URLs, mail links or other schemes.
    expect(pictureSource("data:image/png;base64,AAAA", base, root)).toBeUndefined();
    expect(pictureSource("mailto:a@b.c", base, root)).toBeUndefined();
    expect(pictureSource("javascript:alert(1)", base, root)).toBeUndefined();
  });

  it("writes times and reading time the owner reads", () => {
    const now = new Date(2026, 10, 30, 16, 0);
    expect(whenText(new Date(2026, 10, 30, 15, 58).toISOString(), now)).toBe("2 分钟前");
    expect(whenText(new Date(2026, 10, 30, 9, 5).toISOString(), now)).toBe("今天 09:05");
    expect(whenText(new Date(2026, 10, 29, 22, 0).toISOString(), now)).toBe("昨天 22:00");
    expect(whenText(new Date(2026, 9, 3).toISOString(), now)).toBe("10-03");
    expect(embedHtml("<b>x</b>", false)).toContain("ahDocHeight");
  });

  it("clamps the library sidebar width within readable bounds and page width", () => {
    expect(fitDocsSide(Number.NaN)).toBe(DOCS_SIDE_DEFAULT);
    expect(fitDocsSide(80)).toBe(DOCS_SIDE_MIN);
    expect(fitDocsSide(900)).toBe(DOCS_SIDE_MAX);
    expect(fitDocsSide(310.4, 1000)).toBe(310);
    // Leaves at least DOCS_MAIN_MIN for the article on narrower windows.
    expect(fitDocsSide(400, 620)).toBe(620 - DOCS_MAIN_MIN);
  });

  it("main reads only files inside the docs folder", () => {
    const home = mkdtempSync(join(tmpdir(), "ah-docfiles-"));
    dirs.push(home);
    const root = join(home, "docs");
    mkdirSync(join(root, "a"), { recursive: true });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
    writeFileSync(join(root, "a", "x.png"), png);
    writeFileSync(join(root, "a", "d.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(join(root, "a", "c.html"), "<p>hi</p>");
    const { file, linked } = linkOutside(home, join(root, "a"), "secret.png", png);

    expect(docPicture(join(root, "a", "x.png"), root)).toMatch(/^data:image\/png;base64,/);
    expect(docPicture(join(root, "a", "d.svg"), root)).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(docHtml(join(root, "a", "c.html"), root)).toBe("<p>hi</p>");
    expect(docPicture(file, root)).toBeUndefined();
    expect(docPicture(linked, root)).toBeUndefined();
    expect(docPicture(join(root, "a", "..", "..", "outside", "secret.png"), root)).toBeUndefined();
    expect(insideDocs("a/x.png", root)).toBeUndefined();
    expect(docHtml(join(root, "a", "x.png"), root)).toBeUndefined();
  });

  it("names the article a file is, as the library lists it", () => {
    const root = "/u/.agentherd/docs";
    const articles = new Set([`${root}/调研/构建常驻型智能体`]);
    // docIdOf joins with the platform's separator; compare with `/` so this runs on Windows too.
    const hasIndex = (dir: string) => articles.has(dir.replaceAll("\\", "/"));
    expect(docIdOf(`${root}/调研/构建常驻型智能体/index.md`, root, hasIndex)).toBe(
      "调研/构建常驻型智能体",
    );
    expect(docIdOf(`${root}/随手记.md`, root, hasIndex)).toBe("随手记.md");
    expect(docIdOf(`${root}/调研/笔记.MD`, root, hasIndex)).toBe("调研/笔记.MD");
    // Not in the library: the folder's own index.md, a file inside an article, hidden, not .md.
    expect(docIdOf(`${root}/index.md`, root, hasIndex)).toBeUndefined();
    expect(docIdOf(`${root}/调研/构建常驻型智能体/附录.md`, root, hasIndex)).toBeUndefined();
    expect(docIdOf(`${root}/调研/构建常驻型智能体/a/index.md`, root, hasIndex)).toBeUndefined();
    expect(docIdOf(`${root}/.versions/a.md`, root, hasIndex)).toBeUndefined();
    expect(docIdOf(`${root}/调研/图.png`, root, hasIndex)).toBeUndefined();
    expect(docIdOf(`${root}/../tasks/a.md`, root, hasIndex)).toBeUndefined();
    expect(docIdOf("/tmp/a.md", root, hasIndex)).toBeUndefined();
  });

  it("the pet's 打开 knows an article on disk, and only inside the docs folder", () => {
    const home = mkdtempSync(join(tmpdir(), "ah-docid-"));
    dirs.push(home);
    const root = join(home, "docs");
    mkdirSync(join(root, "调研", "构建常驻型智能体"), { recursive: true });
    writeFileSync(join(root, "调研", "构建常驻型智能体", "index.md"), "# 构建常驻型智能体\n");
    writeFileSync(join(root, "随手记.md"), "# 随手记\n");
    const { file, linked } = linkOutside(home, root, "outside.md", "# outside\n");

    expect(docArticle(join(root, "调研", "构建常驻型智能体", "index.md"), root)).toBe(
      "调研/构建常驻型智能体",
    );
    expect(docArticle(join(root, "随手记.md"), root)).toBe("随手记.md");
    expect(docArticle(file, root)).toBeUndefined();
    expect(docArticle(linked, root)).toBeUndefined();
    expect(docArticle(join(root, "missing.md"), root)).toBeUndefined();
    expect(docArticle(join(root, "调研"), root)).toBeUndefined();
    expect(docArticle("调研/x.md", root)).toBeUndefined();
  });
});
