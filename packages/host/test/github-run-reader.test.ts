import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { Store, validRepository } from "@agentherd/core";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { checkCodex } from "../src/github-run-client.ts";
import { GitHubRunDesktop } from "../src/github-run-desktop.ts";
import { readGitHubRun } from "../src/github-run-reader.ts";
import { PrivatePort } from "./github-run-fixture.ts";

const url = "https://api.github.com/repos/example/paint/actions/runs/1";
let calls = 0;
let authorized = false;
let reply: (value: string) => { statusCode: number; parts: string[] };
let marker = "";
vi.mock("node:https", () => ({
  default: {
    get: (
      to: string,
      options: { agent: boolean; headers: { Authorization: string } },
      send: (response: Readable) => void,
    ) => {
      calls++;
      authorized =
        options.agent === false &&
        to === url &&
        options.headers.Authorization === `Bearer ${marker}`;
      const request = new EventEmitter();
      queueMicrotask(() => {
        try {
          const { statusCode, parts } = reply(marker);
          const response = Object.assign(Readable.from(parts.map((p) => Buffer.from(p))), {
            statusCode,
            headers: { location: "https://example.org/", other: marker },
          });
          send(response);
        } catch (error) {
          request.emit("error", error);
        }
      });
      return request;
    },
  },
}));
afterEach(() => {
  marker = "";
  calls = 0;
  authorized = false;
});

async function run(fake: typeof reply) {
  marker = randomUUID();
  reply = fake;
  const result = await readGitHubRun(url, marker);
  expect(calls).toBe(1);
  expect(authorized).toBe(true);
  expect(JSON.stringify(result).includes(marker)).toBe(false);
  return result;
}

it.each([301, 302, 307, 308, 401, 403, 404, 429, 500])(
  "does not retry or follow HTTP %i",
  async (code) => {
    const result = await run((value) => ({ statusCode: code, parts: [value] }));
    expect(result).toBe(code >= 400 && code < 500 ? "rejected" : "unsure");
  },
);

it("will not send to any other destination or path, even if called directly", async () => {
  for (const other of [
    url.replace("api.github.com", "example.org"),
    `${url}?x`,
    `${url}/logs`,
    url.replace("paint", ".."),
  ]) {
    expect(await readGitHubRun(other, randomUUID())).toBe("unsure");
    expect(calls).toBe(0);
  }
});

it("drops split echoes in fields it would otherwise ignore", async () => {
  expect(
    await run((value) => ({
      statusCode: 200,
      parts: [
        `{"status":"completed","conclusion":"success","other":"${value.slice(0, 10)}`,
        `${value.slice(10)}"}`,
      ],
    })),
  ).toBe("unsure");
});

it("drops service exceptions, request diagnostics and lost replies", async () => {
  expect(
    await run((value) => {
      throw new Error(value);
    }),
  ).toBe("unsure");
});

it.each([
  "malformed",
  "null",
  '{"status":"wrong","conclusion":null}',
  '{"status":"completed","conclusion":"wrong"}',
  '{"status":"queued"}',
])("rejects malformed or unknown fields: %s", async (body) => {
  expect(await run(() => ({ statusCode: 200, parts: [body] }))).toBe("unsure");
});

it("caps the body before parsing it", async () => {
  expect(
    await run(() => ({
      statusCode: 200,
      parts: [" ".repeat(1024 * 1024), '{"status":"completed","conclusion":"success"}'],
    })),
  ).toBe("unsure");
});

it.each([
  { status: "queued", conclusion: null },
  { status: "completed", conclusion: "failure" },
])("keeps just the two result fields", async (expected) => {
  expect(
    await run(() => ({
      statusCode: 200,
      parts: [JSON.stringify({ ...expected, run_attempt: 2, other: "discarded" })],
    })),
  ).toEqual(expected);
});

it.each([
  "../paint",
  "example/..",
  "example/%2F",
  "https://example.org",
  "example/paint?x",
  "example/a/b",
  "example/paint#",
  "owner/repo\n",
  "owner/rep o",
  "owner/",
  "owner/\\a",
])("rejects an ambiguous repository: %s", (repo) => {
  expect(validRepository(repo)).toBe(false);
});

it("does not trust a profile name, shell wrapper, path search or an arbitrary script", async () => {
  for (const command of [
    ["codex-acp"],
    [process.execPath, "index.js"],
    [process.execPath, import.meta.filename],
    [process.execPath, import.meta.filename, "--extra"],
  ]) {
    expect(
      (await checkCodex({ id: "codex", name: "codex", command, env: {}, exporter: null })).status,
    ).not.toBe("matched");
  }
});

it("refuses a matching ACP identity without a verified launch", async () => {
  const store = Store.open(":memory:");
  onTestFinished(() => store.close());
  const desktop = new GitHubRunDesktop();
  const port = new PrivatePort();
  desktop.attach(port);
  const profile = {
    id: "codex",
    name: "Codex",
    command: [process.execPath, import.meta.filename],
    env: {},
    exporter: null,
  };
  desktop.use(store, () => profile);
  expect(desktop.available()).toBe(true);
  const launch = await desktop.prepare(profile);
  expect(launch).toBe(profile);
  expect(desktop.verified(launch, "@agentclientprotocol/codex-acp", "2.5.0")).toBe(false);
});

it("drops a settings check when the Host changes stores", async () => {
  const store = Store.open(":memory:");
  onTestFinished(() => store.close());
  const desktop = new GitHubRunDesktop();
  const port = new PrivatePort();
  desktop.attach(port);
  desktop.use(store);
  port.send({ kind: "settings" });
  desktop.use(undefined);
  await Promise.resolve();
  expect(port.document).toBeUndefined();
});
