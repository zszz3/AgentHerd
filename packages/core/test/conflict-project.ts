import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";

/** A real project with a staged edit the owner's choice must leave alone. */
export function conflictProject(file = "docs") {
  const dir = mkdtempSync(join(tmpdir(), "agentherd-conflict-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  const project = join(dir, "project");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();
  mkdirSync(dirname(join(project, file)), { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Owner");
  git("config", "user.email", "owner@example.com");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(project, file), "original\n");
  writeFileSync(join(project, "a.txt"), "original\n");
  writeFileSync(join(project, ".gitignore"), "ignored.log\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  writeFileSync(join(project, "staged.txt"), "staged\n");
  git("add", "staged.txt");
  const state = () => ({
    head: git("rev-parse", "HEAD"),
    index: readFileSync(join(project, ".git", "index")),
  });
  return { dir, project, state };
}
