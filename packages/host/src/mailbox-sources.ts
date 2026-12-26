// How each kind of mailbox source is looked at (ADR 0099, 0100). Code only: a look fetches what
// is there now and returns it as letters with ids; the mailbox keeps the ids it has seen and passes
// only new ones on, so nothing here decides what is new and no model runs. Timers are not looked
// at; the mailbox runs them itself.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { opendir, statfs } from "node:fs/promises";
import { killTree } from "@agentherd/acp-client";
import {
  type AppTools,
  type CheckResult,
  directMailboxPath,
  fetchMail,
  type GhRun,
  type IntakeKind,
  LETTERS_PER_LOOK,
  type Letter,
  type MailboxCheck,
  type MailboxSource,
  type SocialSource,
  searchItems,
  searchSince,
} from "@agentherd/core";

export const MAILBOX_FETCH_MS = 20_000;
export const MAILBOX_FETCH_MAX = 2_000_000;
export const SCRIPT_TIMEOUT_MS = 60_000;
export const SCRIPT_OUTPUT_MAX = 1_000_000;
/** How much of an issue's or a post's text a letter carries. */
export const LETTER_TEXT = 800;

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AgentHerd";

export type ScriptRun = (
  command: string,
  input: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<string>;

export interface MailboxSourcesOptions {
  gh: GhRun;
  home: string;
  fetchFn?: typeof fetch;
  script?: ScriptRun;
  env?: () => NodeJS.ProcessEnv;
  /** The owner's connected apps (Gmail through Composio), for mail sources. */
  apps?: () => AppTools | undefined;
  /** The owner's 小红书/知乎 accounts, for social sources. */
  socials?: () => readonly SocialSource[];
  now?: () => Date;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function cut(value: string, max = LETTER_TEXT): string {
  const t = value
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function wordsOf(config: Record<string, unknown>): string[] {
  const raw = config.words;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,，、]/) : [];
  return list.map((w) => String(w).trim().toLowerCase()).filter((w) => w !== "");
}

/** Keeps letters that mention one of the words (all of them when there are none). */
export function withWords(letters: Letter[], words: readonly string[]): Letter[] {
  if (words.length === 0) return letters;
  return letters.filter((l) => {
    const hay = `${l.title}\n${l.body ?? ""}`.toLowerCase();
    return words.some((w) => hay.includes(w));
  });
}

// --- GitHub ------------------------------------------------------------------------------------

interface GhIssue {
  number?: number;
  title?: string;
  body?: string | null;
  html_url?: string;
  created_at?: string;
  state?: string;
  user?: { login?: string; type?: string };
  pull_request?: unknown;
  labels?: ({ name?: string } | string)[];
}

interface GhRelease {
  id?: number;
  tag_name?: string;
  name?: string | null;
  body?: string | null;
  html_url?: string;
  draft?: boolean;
  author?: { login?: string };
}

function parseJson<T>(raw: string, what: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`${what} did not answer with JSON`);
  }
}

interface RepositoryState {
  // The last issue or PR number processed, including filtered contributions.
  through: number;
  due: Record<string, number>;
  login?: string;
}

/** Read past the latest page after a burst. Process the oldest unseen items first. */
async function repositoryIssues(gh: GhRun, repo: string, through?: number): Promise<GhIssue[]> {
  const items = new Map<number, GhIssue>();
  const start = Date.now();
  for (let page = 1; ; page++) {
    if (page > 50 || Date.now() - start > 60000)
      throw new Error("GitHub scan exceeds the page or time limit. Narrow the source.");
    const path = `repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=30`;
    const raw = await gh(["api", page === 1 ? path : `${path}&page=${page}`]);
    const batch = parseJson<GhIssue[]>(raw, "GitHub");
    const previous = items.size;
    for (const item of batch) {
      if (typeof item.number !== "number") continue;
      if (through !== undefined && item.number <= through) continue;
      items.set(item.number, item);
    }
    if (
      through === undefined ||
      batch.length < 30 ||
      batch.some((i) => i.number !== undefined && i.number <= through)
    )
      break;
    if (items.size === previous) throw new Error("GitHub returned a repeated issue page");
  }
  return [...items.values()];
}

export async function githubLogin(gh: GhRun): Promise<string> {
  const login = (await gh(["api", "user", "--jq", ".login"])).trim();
  if (!login) throw new Error("GitHub did not return the signed-in account");
  return login;
}

export async function githubLetters(gh: GhRun, config: Record<string, unknown>): Promise<Letter[]> {
  return (await repositoryLook(gh, config)).letters;
}

async function repositoryLook(
  gh: GhRun,
  config: Record<string, unknown>,
  previous?: unknown,
  now = new Date(),
): Promise<CheckResult> {
  const repo = text(config.repo).trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("github needs repo as owner/name");
  const what =
    Array.isArray(config.what) && config.what.length > 0
      ? config.what.map(String)
      : ["issues", "releases"];
  const letters: Letter[] = [];
  const words = wordsOf(config);
  const follow = config.remind === true || config.skipOwn === true || config.skipBots === true;
  const old = previous as RepositoryState | undefined;
  let partial = false;
  const state: RepositoryState = { through: old?.through ?? 0, due: { ...old?.due } };
  if (what.includes("issues") || what.includes("prs")) {
    if (config.skipOwn === true || config.remind === true) {
      state.login = await githubLogin(gh);
      if (old?.login && old.login !== state.login)
        throw new Error("GitHub account changed. Check the repository source.");
    }
    const items = await repositoryIssues(gh, repo, old?.through);
    // Reserve room for the ten releases that may share this delivery.
    if (old) items.sort((a, b) => Number(a.number) - Number(b.number));
    const limit = LETTERS_PER_LOOK - (what.includes("releases") ? 10 : 0);
    for (const i of items) {
      if (old && letters.length >= limit) {
        partial = true;
        break;
      }
      if (typeof i.number !== "number") continue;
      state.through = Math.max(state.through, i.number);
      const pr = i.pull_request !== undefined;
      if (pr ? !what.includes("prs") : !what.includes("issues")) continue;
      if ((config.skipOwn === true || config.skipBots === true) && !i.user?.login) {
        throw new Error(`GitHub did not return the author of #${i.number}`);
      }
      if (config.skipOwn === true && i.user?.login?.toLowerCase() === state.login?.toLowerCase())
        continue;
      if (config.skipBots === true && (i.user?.type === "Bot" || i.user?.login?.endsWith("[bot]")))
        continue;
      const labels = (i.labels ?? [])
        .map((l) => (typeof l === "string" ? l : text(l.name)))
        .filter((l) => l !== "");
      const by = i.user?.login === undefined ? "" : `@${i.user.login}`;
      const head = [by, labels.length === 0 ? "" : `标签：${labels.join("、")}`]
        .filter((s) => s !== "")
        .join(" · ");
      const letter: Letter = {
        id: `${pr ? "pr" : "issue"}:${i.number}`,
        title: `${pr ? "PR " : ""}#${i.number} ${text(i.title)}`,
        body: cut([head, text(i.body)].filter((s) => s !== "").join("\n")),
        ...(i.html_url === undefined ? {} : { link: i.html_url }),
      };
      if (withWords([letter], words).length === 0) continue;
      letters.push(letter);
      if (config.remind === true && i.state !== "closed") {
        const opened = Date.parse(i.created_at ?? "");
        if (!Number.isFinite(opened)) throw new Error("GitHub did not return an opening time");
        const due = opened + Number(config.remindHours ?? 48) * 3600000;
        if (old || due > now.getTime()) state.due[letter.id] = due;
      }
    }
    if (old) letters.reverse();
  }
  if (what.includes("releases")) {
    const raw = await gh(["api", `repos/${repo}/releases?per_page=10`]);
    const releases: Letter[] = [];
    for (const r of parseJson<GhRelease[]>(raw, "GitHub")) {
      if (typeof r.id !== "number" || r.draft === true) continue;
      const name = text(r.name).trim();
      const tag = text(r.tag_name);
      releases.push({
        id: `release:${r.id}`,
        title: `发布 ${tag}${name !== "" && name !== tag ? ` ${name}` : ""}`,
        body: cut(text(r.body)),
        ...(r.html_url === undefined ? {} : { link: r.html_url }),
      });
    }
    letters.push(...withWords(releases, words));
  }
  if (!follow) return { letters };
  const reminders: Letter[] = [];
  if (state.login && config.remind === true) {
    // An item can still be waiting long after it falls off the repository's first page.
    const pending = Object.entries(state.due)
      .filter(([, at]) => at <= now.getTime())
      .sort((a, b) => a[1] - b[1]);
    for (const [id] of pending.slice(0, REMIND_PER_LOOK)) {
      const [kind, number] = id.split(":");
      const pr = kind === "pr";
      const link = `https://github.com/${repo}/${pr ? "pull" : "issues"}/${number}`;
      if (await stillWaits(gh, link, state.login)) {
        reminders.push({ id, title: `${pr ? "PR" : "Issue"} ${repo}#${number}`, link });
      }
      delete state.due[id];
    }
  }
  return { letters, state, reminders, ...(partial ? { partial: true } : {}) };
}

// --- RSS and Atom ------------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decode(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
      if (code.startsWith("#x") || code.startsWith("#X"))
        return String.fromCodePoint(Number.parseInt(code.slice(2), 16));
      if (code.startsWith("#")) return String.fromCodePoint(Number.parseInt(code.slice(1), 10));
      return ENTITIES[code.toLowerCase()] ?? all;
    });
}

function plain(html: string): string {
  return decode(
    decode(html)
      .replace(/<(br|\/p|\/li|\/h\d)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(block);
  return m?.[1];
}

function atomLink(block: string): string | undefined {
  const links = [...block.matchAll(/<link\b([^>]*)\/?>/gi)].map((m) => m[1] ?? "");
  const pick =
    links.find((a) => /rel=["']alternate["']/i.test(a)) ??
    links.find((a) => !/rel=/i.test(a)) ??
    links[0];
  return pick === undefined ? undefined : /href=["']([^"']+)["']/i.exec(pick)?.[1];
}

/** The items of an RSS or Atom feed as letters, in the feed's order. */
export function feedLetters(xml: string): Letter[] {
  const items = [...xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)].map((m) => m[0]);
  const letters: Letter[] = [];
  for (const block of items) {
    const title = plain(tag(block, "title") ?? "");
    const rawLink = tag(block, "link");
    const link = decode(
      rawLink !== undefined && rawLink.trim() !== "" ? rawLink.trim() : (atomLink(block) ?? ""),
    ).trim();
    const id = decode((tag(block, "guid") ?? tag(block, "id") ?? "").trim()) || link || title;
    if (id === "") continue;
    const body = plain(
      tag(block, "description") ?? tag(block, "summary") ?? tag(block, "content") ?? "",
    );
    letters.push({
      id,
      title: title === "" ? "(no title)" : title,
      body: cut(body),
      ...(/^https?:\/\//.test(link) ? { link } : {}),
    });
  }
  return letters;
}

async function fetchText(
  fetchFn: typeof fetch,
  url: string,
  accept: string,
  strict = false,
): Promise<string> {
  const res = await fetchFn(url, {
    headers: { "user-agent": UA, accept },
    signal: AbortSignal.timeout(MAILBOX_FETCH_MS),
    redirect: strict ? "error" : "follow",
  });
  if (!res.ok) {
    const retry = Number(res.headers.get("retry-after"));
    const error = new Error(`${new URL(url).host} answered ${res.status}`);
    if (Number.isFinite(retry) && retry > 0)
      Object.assign(error, { retryMs: Math.min(86400, retry) * 1000 });
    throw error;
  }
  if (strict && (res.redirected || res.status !== 200)) throw new Error("Unexpected page response");
  const reader = res.body?.getReader();
  if (!reader) throw new Error("Empty response");
  const decoder = new TextDecoder();
  let body = "",
    size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAILBOX_FETCH_MAX) {
      await reader.cancel();
      throw new Error("Mailbox response exceeds 2 MB");
    }
    body += decoder.decode(value, { stream: true });
  }
  return body + decoder.decode();
}

// --- Hacker News -------------------------------------------------------------------------------

interface HnHit {
  objectID?: string;
  title?: string | null;
  url?: string | null;
  points?: number | null;
  num_comments?: number | null;
  author?: string;
}

/** New Hacker News stories with the words, optionally only those with enough points. */
export async function hnLetters(
  fetchFn: typeof fetch,
  config: Record<string, unknown>,
): Promise<Letter[]> {
  const words = text(config.words).trim();
  if (words === "") throw new Error("hn needs words to search");
  const points = typeof config.points === "number" && config.points > 0 ? config.points : 0;
  const params = new URLSearchParams({ query: words, tags: "story", hitsPerPage: "30" });
  if (points > 0) params.set("numericFilters", `points>=${points}`);
  const raw = await fetchText(
    fetchFn,
    `https://hn.algolia.com/api/v1/search_by_date?${params.toString()}`,
    "application/json",
  );
  const hits = parseJson<{ hits?: HnHit[] }>(raw, "Hacker News").hits ?? [];
  return hits
    .filter((h) => typeof h.objectID === "string")
    .map((h) => {
      const discussion = `https://news.ycombinator.com/item?id=${h.objectID}`;
      return {
        id: `hn:${h.objectID}`,
        title: text(h.title),
        body: `${h.points ?? 0} points · ${h.num_comments ?? 0} comments · discussion: ${discussion}`,
        link: typeof h.url === "string" && h.url !== "" ? h.url : discussion,
      };
    });
}

// --- GitHub work for the owner (ADR 0052, 0100) ------------------------------------------------

const WORK_KINDS: Record<string, IntakeKind> = { assigned: "issues", reviews: "reviews" };

/** How long an item may wait for the owner before the one reminder. */
export const REMIND_AFTER_MS = 2 * 24 * 60 * 60_000;
/** Items whose state is read in one look; the rest wait for the next look. */
const REMIND_PER_LOOK = 20;
/** Items a source follows; the oldest ones no longer found are forgotten first. */
const FOLLOW_KEEP = 400;

/** What a work source that reminds keeps: when each item is due, or null once it is settled. */
interface WorkState {
  due: Record<string, string | null>;
}

const ANSWERED_QUERY =
  "query($url:URI!,$login:String!,$before:String){resource(url:$url){" +
  "... on Issue{state comments(last:100,before:$before){nodes{viewerDidAuthor} pageInfo{hasPreviousPage startCursor}}} " +
  "... on PullRequest{state comments(last:100,before:$before){nodes{viewerDidAuthor} pageInfo{hasPreviousPage startCursor}} " +
  "reviews(last:1,author:$login,states:[APPROVED,CHANGES_REQUESTED,COMMENTED,DISMISSED]){totalCount}}}}";

interface Answered {
  errors?: unknown[];
  data?: {
    resource?: {
      state?: string;
      comments?: {
        nodes?: { viewerDidAuthor?: boolean }[];
        pageInfo?: { hasPreviousPage?: boolean; startCursor?: string | null };
      };
      reviews?: { totalCount?: number };
    } | null;
  };
}

/** Whether an item is open with no comment or submitted review by the owner, read from GitHub now. */
export async function contributionStatus(gh: GhRun, links: string[], account?: string) {
  const login = await githubLogin(gh);
  if (account && login !== account) throw new Error("GitHub account changed");
  const open: string[] = [];
  for (const link of links) {
    if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(issues|pull)\/([1-9]\d*)$/.test(link))
      throw new Error("Invalid GitHub link");
    if (await stillWaits(gh, link, login)) open.push(link);
  }
  return { login, open };
}
async function stillWaits(gh: GhRun, url: string, login: string): Promise<boolean> {
  let before: string | undefined;
  for (;;) {
    const raw = await gh([
      "api",
      "graphql",
      "-f",
      `query=${ANSWERED_QUERY}`,
      "-f",
      `url=${url}`,
      "-f",
      `login=${login}`,
      ...(before === undefined ? [] : ["-f", `before=${before}`]),
    ]);
    const response = parseJson<Answered>(raw, "GitHub");
    const item = response.errors?.length ? undefined : response.data?.resource;
    if (item?.state === undefined || item.comments?.nodes === undefined) {
      throw new Error(`GitHub did not say whether ${url} was answered`);
    }
    if (item.state === "CLOSED" || item.state === "MERGED") return false;
    if (
      item.state !== "OPEN" ||
      (/\/pull\/\d+$/.test(url) && typeof item.reviews?.totalCount !== "number")
    ) {
      throw new Error(`GitHub did not return a complete status for ${url}`);
    }
    if ((item.reviews?.totalCount ?? 0) > 0) return false;
    if (item.comments.nodes.some((c) => c.viewerDidAuthor === true)) return false;
    const page = item.comments.pageInfo;
    if (
      item.comments.nodes.some((c) => typeof c.viewerDidAuthor !== "boolean") ||
      typeof page?.hasPreviousPage !== "boolean"
    ) {
      throw new Error(`Incomplete GitHub comments for ${url}`);
    }
    if (!page.hasPreviousPage) return true;
    if (!page.startCursor || before === page.startCursor)
      throw new Error("Invalid GitHub comment cursor");
    before = page.startCursor;
  }
}

/**
 * Open issues assigned to the owner and pull requests asking for their review; id is the address.
 * With `remind`, an item is due two days after it was opened, or after it was first seen when it
 * was already older. What is that old on the first look is settled: nothing old is told.
 */
export async function workLetters(
  gh: GhRun,
  config: Record<string, unknown>,
  state?: unknown,
  now: Date = new Date(),
): Promise<CheckResult> {
  const what = (Array.isArray(config.what) ? config.what.map(String) : []).filter(
    (w) => WORK_KINDS[w] !== undefined,
  );
  if (what.length === 0) throw new Error('work needs what: ["assigned"] or ["reviews"]');
  const repo = text(config.repo).trim();
  const label = text(config.label).trim();
  const remind = config.remind === true;
  const old = (state as WorkState | undefined)?.due;
  const found: Record<string, string | null> = {};
  const letters: Letter[] = [];
  for (const w of what) {
    const kind = WORK_KINDS[w] as IntakeKind;
    const items = await searchItems(gh, {
      kind,
      ...(repo === "" ? {} : { repo }),
      ...(label === "" ? {} : { label }),
      ...(config.skipOwn === true ? { skipOwn: true } : {}),
      ...(remind ? { waiting: true } : {}),
    });
    for (const item of items) {
      letters.push({
        id: item.url,
        title: `${kind === "issues" ? "派给你的 issue" : "等你评审的 PR"} ${item.repo} #${item.number} ${item.title}`,
        link: item.url,
      });
      if (!remind) continue;
      const known = old?.[item.url];
      if (known !== undefined) {
        found[item.url] = known;
        continue;
      }
      const due = Date.parse(item.createdAt ?? "") + REMIND_AFTER_MS;
      if (due > now.getTime()) found[item.url] = new Date(due).toISOString();
      else {
        found[item.url] =
          old === undefined ? null : new Date(now.getTime() + REMIND_AFTER_MS).toISOString();
      }
    }
  }
  if (!remind) return { letters };

  const reminders: Letter[] = [];
  const dueNow = letters
    .filter((l) => {
      const at = found[l.id];
      return typeof at === "string" && Date.parse(at) <= now.getTime();
    })
    .slice(0, REMIND_PER_LOOK);
  if (dueNow.length > 0) {
    const login = await githubLogin(gh);
    for (const letter of dueNow) {
      if (await stillWaits(gh, letter.id, login)) reminders.push(letter);
      found[letter.id] = null;
    }
  }
  // An item the search does not show now keeps its entry, so it is not told twice if it comes back.
  const gone = Object.entries(old ?? {}).filter(([url]) => found[url] === undefined);
  const due = Object.fromEntries([...Object.entries(found), ...gone].slice(0, FOLLOW_KEEP));
  return { letters, state: { due }, reminders };
}

// --- Gmail (ADR 0048, 0100) ---------------------------------------------------------------------

/** New mail matching the search since the source was made; id is Gmail's. */
export async function mailLetters(
  apps: AppTools | undefined,
  source: MailboxSource,
): Promise<Letter[]> {
  const query = text(source.config.query).trim();
  if (query === "") throw new Error("mail needs a Gmail search as query");
  if (apps === undefined) throw new Error("Gmail is not connected; connect it in 应用连接");
  const found = await fetchMail(apps, searchSince(query, source.createdAt));
  return found
    .filter((m) => m.at === "" || m.at >= source.createdAt)
    .map((m) => ({
      id: m.id,
      title: `${m.sender}：${m.subject}`,
      body: cut(m.preview),
      ...(/^https?:\/\//.test(m.url) ? { link: m.url } : {}),
    }));
}

// --- 小红书 and 知乎 notices (ADR 0058, 0100) -------------------------------------------------------

/**
 * Comments, answers and @ on the owner's account; id is the platform's. A platform that is not
 * signed in is skipped (not a look). After the first look the notices are read only when the
 * platform says something is unread, because reading them may mark them read.
 */
export async function socialLetters(
  socials: readonly SocialSource[],
  source: MailboxSource,
): Promise<{ letters: Letter[]; skipped?: boolean }> {
  const platform = text(source.config.platform);
  const account = socials.find((s) => s.platform === platform);
  if (account === undefined || !account.ready()) return { letters: [], skipped: true };
  if (source.started && ((await account.unread()).mentions ?? 0) === 0) return { letters: [] };
  const notices = await account.notices("mentions");
  return {
    letters: notices.map((n) => ({
      id: n.id,
      title: `${n.who}${n.on === undefined || n.on === "" ? "" : `在「${cut(n.on, 40)}」`}：${cut(n.text, 120)}`,
      body: cut(n.text),
      ...(n.url === undefined ? {} : { link: n.url }),
    })),
  };
}

// --- A script the owner (or a task) wrote ------------------------------------------------------

/** Runs a command through the shell, feeding `input` on stdin, and returns what it printed. */
export const runScript: ScriptRun = (command, input, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: opts.cwd,
      env: opts.env,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let bytes = 0;
    const terminate = () => {
      if (process.platform === "win32" || !child.pid) {
        killTree(child, "SIGKILL");
        return;
      }
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    let err = "";
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      terminate();
      finish(() => reject(new Error(`the script ran longer than ${opts.timeoutMs / 1000} s`)));
    }, opts.timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      if (done) return;
      bytes += Buffer.byteLength(d);
      if (bytes > SCRIPT_OUTPUT_MAX) {
        terminate();
        finish(() => reject(new Error("the script printed more than 1 MB")));
        return;
      }
      out += d;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      err = (err + d).slice(-2000);
    });
    child.on("error", (e) => finish(() => reject(e)));
    child.on("close", (code) =>
      finish(() => {
        if (code === 0) resolve(out);
        else {
          const tail = err.trim().split("\n").slice(-3).join(" ");
          reject(new Error(`the script exited with ${code}${tail === "" ? "" : `: ${tail}`}`));
        }
      }),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

/** Reads a script's answer: {"letters": [...], "state": ...}, or just the list of letters. */
export function scriptAnswer(out: string): { letters: Letter[]; state?: unknown } {
  const t = out.trim();
  if (t === "") return { letters: [] };
  let value: unknown;
  try {
    value = JSON.parse(t);
  } catch {
    throw new Error(`the script printed no JSON: ${t.slice(0, 120)}`);
  }
  if (Array.isArray(value)) return { letters: value as Letter[] };
  if (value !== null && typeof value === "object") {
    const v = value as { letters?: unknown; state?: unknown };
    if (v.letters !== undefined && !Array.isArray(v.letters))
      throw new Error("letters must be a list");
    return {
      letters: (v.letters as Letter[] | undefined) ?? [],
      ...("state" in v ? { state: v.state } : {}),
    };
  }
  throw new Error('the script must print {"letters": [...], "state": ...}');
}

// --- All of them -------------------------------------------------------------------------------

/** The host reads one approved target. Each transition gets a new stable occurrence. */
async function readTarget(
  fetchFn: typeof fetch,
  source: MailboxSource,
  state: unknown,
): Promise<CheckResult> {
  const cfg = source.config;
  const previous = state as { value?: string; low?: boolean; files?: string[] } | undefined;
  if (cfg.reader === "page") {
    const url = new URL(String(cfg.url));
    const match = text(cfg.match).trim();
    if (!match || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new Error("Invalid page target");
    const html = await fetchText(fetchFn, url.href, "text/html, text/plain", true);
    if (/<input\b[^>]*\btype\s*=\s*["']?password/i.test(html))
      throw new Error("Sign in again to read this page");
    const lines = plain(
      html
        .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
        .replace(/<\/(div|section|main)>/gi, "\n"),
    )
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.includes(match));
    const value = lines[0];
    if (lines.length !== 1 || !value || value.length > 250)
      throw new Error(
        `Expected one short line containing the selected text, found ${lines.length}. Check the match.`,
      );
    const changed = previous?.value !== value;
    return {
      state: { value },
      letters: changed
        ? [
            {
              id: randomUUID(),
              title: source.name,
              body: previous?.value ? `${previous.value} → ${value}` : value,
              link: url.href,
            },
          ]
        : [],
    };
  }
  const dir = await directMailboxPath(text(cfg.cwd));
  if (!dir) throw new Error("Choose an absolute directory without a symbolic link");
  if (cfg.reader === "disk") {
    const limit = Number(cfg.belowGB);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid disk threshold");
    const fs = await statfs(dir);
    const gb = (fs.bavail * fs.bsize) / 1e9;
    const low = gb < limit;
    return {
      state: { low },
      letters:
        source.id === "try" || (low && !previous?.low)
          ? [
              {
                id: randomUUID(),
                title: `${dir} · ${gb.toFixed(2)} GB`,
                body: `${gb.toFixed(2)} GB ${low ? "<" : "≥"} ${limit} GB`,
              },
            ]
          : [],
    };
  }
  if (cfg.reader !== "files") throw new Error("Unknown mailbox reader");
  const files: string[] = [];
  const before = new Set(previous?.files);
  const suffix = text(cfg.match).toLowerCase();
  let count = 0;
  for await (const entry of await opendir(dir)) {
    if (++count > 10000) throw new Error("Directory exceeds 10000 entries");
    if (entry.isFile() && entry.name.toLowerCase().endsWith(suffix)) files.push(entry.name);
  }
  return {
    state: { files },
    letters: files
      .filter((name) => !before.has(name))
      .map((title) => ({ id: randomUUID(), title })),
  };
}

export function mailboxCheck(opts: MailboxSourcesOptions): MailboxCheck {
  const fetchFn = opts.fetchFn ?? fetch;
  const script = opts.script ?? runScript;
  return async (source: MailboxSource, state: unknown) => {
    const config = source.config;
    switch (source.kind) {
      case "github":
        return repositoryLook(opts.gh, config, state, opts.now?.());
      case "rss": {
        const url = text(config.url).trim();
        if (!/^https?:\/\/\S+$/.test(url)) throw new Error("rss needs the feed's url");
        const xml = await fetchText(
          fetchFn,
          url,
          "application/rss+xml, application/atom+xml, application/xml, text/xml",
        );
        if (!/<(?:rss|feed|rdf:RDF)\b/i.test(xml)) throw new Error("Expected an RSS or Atom feed");
        return { letters: withWords(feedLetters(xml), wordsOf(config)) };
      }
      case "hn":
        return { letters: await hnLetters(fetchFn, config) };
      case "work":
        return workLetters(opts.gh, config, state, opts.now?.());
      case "mail":
        return { letters: await mailLetters(opts.apps?.(), source) };
      case "social":
        return socialLetters(opts.socials?.() ?? [], source);
      case "script": {
        if (config.reader) return readTarget(fetchFn, source, state);
        const command = text(config.command).trim();
        if (command === "") throw new Error("script needs a command");
        const out = await script(command, `${JSON.stringify({ state: state ?? null })}\n`, {
          cwd: text(config.cwd).trim() || opts.home,
          env: opts.env?.() ?? process.env,
          timeoutMs: SCRIPT_TIMEOUT_MS,
        });
        return scriptAnswer(out);
      }
      default:
        return { letters: [] };
    }
  };
}
