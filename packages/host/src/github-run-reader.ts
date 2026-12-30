import https from "node:https";
import { type RunOutcome, validRepository } from "@agentherd/core";
import { redact } from "@agentherd/rules";

const STATUS = new Set(["queued", "in_progress", "completed", "requested", "waiting", "pending"]);
const CONCLUSION = new Set([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "startup_failure",
]);

function result(body: string, value: string): RunOutcome {
  if (body.includes(value)) return "unsure";
  const data: unknown = JSON.parse(body);
  if (!data || typeof data !== "object" || !("status" in data) || !("conclusion" in data))
    return "unsure";
  const { status, conclusion } = data;
  if (
    typeof status !== "string" ||
    !STATUS.has(status) ||
    !(conclusion === null || (typeof conclusion === "string" && CONCLUSION.has(conclusion)))
  )
    return "unsure";
  const safe = { status, conclusion };
  const text = JSON.stringify(safe);
  return text.includes(value) || redact(text) !== text ? "unsure" : safe;
}

/** A fresh HTTPS connection, no redirect handler, cookies, proxy dispatcher or retries. */
export function readGitHubRun(url: string, value: string): Promise<RunOutcome> {
  const match =
    /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/actions\/runs\/([1-9]\d*)$/.exec(url);
  if (!match || !validRepository(match[1]) || !Number.isSafeInteger(Number(match[2])))
    return Promise.resolve("unsure");
  return new Promise((resolve) => {
    const abort = new AbortController();
    const finish = (outcome: RunOutcome) => {
      clearTimeout(timer);
      resolve(outcome);
      abort.abort();
    };
    const timer = setTimeout(() => finish("unsure"), 15_000);
    try {
      const request = https.get(
        url,
        {
          agent: false,
          signal: abort.signal,
          headers: {
            "User-Agent": "AgentHerd",
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${value}`,
          },
        },
        (response) => {
          response.on("error", () => finish("unsure"));
          const code = response.statusCode ?? 0;
          if (code !== 200) {
            finish(code >= 400 && code < 500 ? "rejected" : "unsure");
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 1024 * 1024) return finish("unsure");
            chunks.push(chunk);
          });
          response.on("end", () => {
            try {
              finish(result(Buffer.concat(chunks).toString("utf8"), value));
            } catch {
              finish("unsure");
            }
          });
        },
      );
      request.on("error", () => finish("unsure"));
    } catch {
      finish("unsure");
    }
  });
}
