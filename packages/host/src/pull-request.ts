// Reads a pull request for a review (docs/spec/04-herder.md "Goals"). Only GET requests: nothing is
// cloned, run or written on GitHub.

import { posix } from "node:path";
import type { GhRun, PullReader } from "@agentherd/core";
import { githubLogin } from "./mailbox-sources.ts";

const DIFF_MAX = 600_000;
const FILE_MAX = 200_000;
const FILES_MAX = 40;
const PAGE = 100;

interface GhPull {
  title?: string;
  body?: string | null;
  state?: string;
  created_at?: string;
  user?: { login?: string; type?: string };
  head?: { sha?: string };
  labels?: { name?: string }[];
}
interface GhFile {
  filename?: string;
  status?: string;
  patch?: string;
}

export function pullReader(gh: GhRun): PullReader {
  const api = (url: string) => {
    const [, repo, number] =
      /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(url) ?? [];
    if (!repo || !number || repo.split("/").some((part) => /^\.+$/.test(part)))
      throw new Error("Invalid pull request link");
    return { repo, path: `repos/${repo}/pulls/${number}` };
  };
  const pull = async (url: string) => {
    const p = JSON.parse(await gh(["api", api(url).path])) as GhPull;
    if (!p.title || !p.state || !p.user?.login || !p.created_at || !p.head?.sha)
      throw new Error("GitHub did not return the whole pull request");
    return { ...p, title: p.title, author: p.user.login, created: p.created_at, sha: p.head.sha };
  };
  return {
    async look(url) {
      const [p, login] = [await pull(url), await githubLogin(gh)];
      return {
        title: p.title,
        own: p.author.toLowerCase() === login.toLowerCase(),
        bot: p.user?.type === "Bot" || p.author.endsWith("[bot]"),
        open: p.state === "open",
        createdAt: p.created,
        head: p.sha,
        labels: (p.labels ?? []).flatMap((l) => (l.name ? [l.name] : [])),
      };
    },
    async files(url, head) {
      const { repo, path } = api(url);
      const diff = await gh(["api", path, "-H", "Accept: application/vnd.github.diff"]);
      if (diff.length > DIFF_MAX) throw new Error("The diff is too large to review as a whole");
      const changed: GhFile[] = [];
      for (let page = 1; ; page++) {
        const batch = JSON.parse(
          await gh(["api", `${path}/files?per_page=${PAGE}&page=${page}`]),
        ) as GhFile[];
        changed.push(...batch);
        if (batch.length < PAGE) break;
      }
      const out: { name: string; text: string }[] = [];
      const index: string[] = [];
      for (const [i, file] of changed.entries()) {
        const name = file.filename ?? "";
        // No patch: a binary file, or a change GitHub does not show.
        let where = "content not included";
        if (
          name &&
          file.patch !== undefined &&
          file.status !== "removed" &&
          out.length < FILES_MAX
        ) {
          const at = name.split("/").map(encodeURIComponent).join("/");
          const text = await gh([
            "api",
            `repos/${repo}/contents/${at}?ref=${head}`,
            "-H",
            "Accept: application/vnd.github.raw+json",
          ]);
          if (text.length <= FILE_MAX) {
            // Numbered names: a path from the pull request never decides where a file goes.
            const base = posix
              .basename(name)
              .replace(/[^\w.-]/g, "_")
              .slice(-80);
            where = `files/${String(i + 1).padStart(3, "0")}-${base}.txt`;
            out.push({ name: where, text });
          }
        }
        index.push(`- ${JSON.stringify(name)} (${file.status ?? "changed"}): ${where}`);
      }
      const p = await pull(url);
      if (p.sha !== head) throw new Error("The pull request changed while it was read");
      const about = [
        `# ${p.title}`,
        `${url}\nAuthor: ${p.author}\nCommit: ${head}`,
        `## Changed files\n\n${index.join("\n")}`,
        `## Description (written by the author)\n\n${p.body ?? ""}`,
      ].join("\n\n");
      return [{ name: "pull-request.md", text: about }, { name: "pull.diff", text: diff }, ...out];
    },
  };
}
