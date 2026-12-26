import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { remoteAddress } from "../src/projects.ts";
import { Store } from "../src/store.ts";

const HTTPS = "https://github.com/me/shop-api.git";
const AT = "2026-12-25T00:00:00.000Z";
let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agentherd-projects-"));
  store = Store.open(":memory:");
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });

/** A repository whose first commit differs from that of every other name. */
function repo(name: string, remote?: string): string {
  const path = join(dir, name);
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, "config", "user.email", "o@example.com");
  git(path, "config", "user.name", "Owner");
  writeFileSync(join(path, "a.txt"), name);
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", name);
  if (remote !== undefined) git(path, "remote", "add", "origin", remote);
  return path;
}

function clone(from: string, name: string, remote?: string): string {
  const path = join(dir, name);
  git(dir, "clone", "-q", from, path);
  git(path, "remote", "remove", "origin");
  if (remote !== undefined) git(path, "remote", "add", "origin", remote);
  return path;
}

const project = async (path: string) => (await store.projects.use(path, AT)).projectId;

describe("remoteAddress", () => {
  it("is one for the ssh and https forms, without user name and password", () => {
    for (const form of [
      HTTPS,
      "https://me:secret@github.com/me/shop-api",
      "git@github.com:me/shop-api.git",
      "github.com:me/shop-api",
      "ssh://git@github.com:22/me/shop-api.git/",
      "https://GitHub.com/Me/Shop-API.git",
    ]) {
      expect(remoteAddress(form), form).toBe("github.com/me/shop-api");
    }
    expect(remoteAddress("https://git.example:8443/a/b")).toBe("git.example:8443/a/b");
  });

  it("is none for a path on this computer", () => {
    for (const path of [
      "../shop",
      "/srv/git/shop.git",
      "C:\\code\\shop",
      "C:/code/shop",
      "file:///srv/shop",
    ]) {
      expect(remoteAddress(path), path).toBeUndefined();
    }
  });
});

describe("ProjectStore", () => {
  it("joins folders with one remote address, or one first commit when a side has no address", async () => {
    const work = repo("work", HTTPS);
    const id = await project(work);
    expect(await project(repo("other-history", "git@github.com:me/shop-api.git"))).toBe(id);
    expect(await project(clone(work, "no-remote"))).toBe(id);
    expect(store.projects.projects()).toHaveLength(1);
  });

  it("keeps a fork, and a folder with only the same name, apart", async () => {
    const work = repo("a/demo", HTTPS);
    const fork = clone(work, "fork", "https://github.com/you/shop-api.git");
    const ids = [await project(work), await project(fork), await project(repo("b/demo"))];
    expect(new Set(ids).size).toBe(3);
    // It fits both forks equally well.
    expect(ids).not.toContain(await project(clone(work, "unclear")));
  });

  it("keeps the ids of a folder when its repository gets an address or changes it", async () => {
    const work = repo("work");
    const first = await store.projects.use(work, AT);
    git(work, "remote", "add", "origin", HTTPS);
    expect(await store.projects.use(work, AT)).toEqual(first);
    git(work, "remote", "set-url", "origin", "https://gitlab.com/me/shop-api");
    expect(await store.projects.use(work, AT)).toEqual(first);
    expect(await project(repo("new", "git@gitlab.com:me/shop-api.git"))).toBe(first.projectId);
  });

  it("gives another repository in the same place new ids", async () => {
    const first = await store.projects.use(repo("work"), AT);
    rmSync(join(dir, "work", ".git"), { recursive: true, force: true });
    writeFileSync(join(dir, "work", "b.txt"), "b");
    const again = await store.projects.use(repo("work", HTTPS), AT);
    expect(again.projectId).not.toBe(first.projectId);
    expect(again.id).not.toBe(first.id);
    expect(store.projects.folders()).toEqual([again]);
  });

  it("puts a folder inside a repository in that repository's project", async () => {
    const work = repo("work");
    mkdirSync(join(work, "packages", "web"), { recursive: true });
    const id = await project(work);
    expect(await project(join(work, "packages", "web"))).toBe(id);
    expect(store.projects.folders()).toHaveLength(2);
    expect(store.projects.projects()[0]?.name).toBe("work");
  });

  it("does not take the oldest commit of a shallow clone for the first", async () => {
    const work = repo("work");
    git(work, "commit", "-q", "--allow-empty", "-m", "second");
    git(
      dir,
      "clone",
      "-q",
      "--depth",
      "1",
      `file://${work.replace(/^([A-Z]:)/, "/$1").replaceAll("\\", "/")}`,
      "shallow",
    );
    await project(join(dir, "shallow"));
    expect(store.projects.projects()[0]?.firstCommit).toBeUndefined();
  });

  it("takes folders without git and repositories without a commit", async () => {
    mkdirSync(join(dir, "plain"));
    mkdirSync(join(dir, "empty"));
    git(join(dir, "empty"), "init", "-q");
    const plain = await project(join(dir, "plain"));
    expect(await project(join(dir, "empty"))).not.toBe(plain);
    expect(await project(join(dir, "plain"))).toBe(plain);
  });

  it("makes one project when two tasks start in a folder at once", async () => {
    const work = repo("work", HTTPS);
    const [a, b] = await Promise.all([project(work), project(work)]);
    expect(a).toBe(b);
    expect(store.projects.folders()).toHaveLength(1);
  });

  it("notes the last use, never an earlier one", async () => {
    const work = repo("work");
    await store.projects.use(work, "2026-12-25T10:00:00.000Z");
    expect((await store.projects.use(work, AT)).lastUsed).toBe("2026-12-25T10:00:00.000Z");
  });

  it("adds the tables to a version-26 database, keeps no address, and survives a restart", async () => {
    const path = join(dir, "herd.db");
    Store.open(path).close();
    const raw = new DatabaseSync(path);
    raw.exec(
      "DROP TABLE projects; DROP TABLE project_folders; UPDATE schema_version SET version = 26",
    );
    raw.close();
    let file = Store.open(path);
    const folder = await file.projects.use(repo("work", "https://me:secret@git.example/me/x"), AT);
    file.close();
    file = Store.open(path);
    expect(file.projects.folders()).toEqual([folder]);
    expect(JSON.stringify(file.projects.projects())).not.toMatch(/secret|git\.example/);
    file.close();
  });
});
