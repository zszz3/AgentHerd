import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AgentConnection, startAgent } from "@agentherd/acp-client";
import { expect, it, onTestFinished, vi } from "vitest";
import { resolveProfile } from "../src/profiles.ts";
import { verifyProfile } from "../src/verify.ts";

const MOCK_BIN = fileURLToPath(new URL("../../mock-agent/bin/mock-agent.ts", import.meta.url));

it.each([
  { settings: "new_mode: default", ok: true },
  { settings: "new_mode: default\nconfig_mode: default", ok: true },
  { settings: "new_mode: auto", ok: false },
  { settings: "", ok: false },
  { settings: "config_mode: default", ok: false },
  { settings: "new_mode: default\nconfig_mode: auto", ok: false },
])("checks Qwen Code without a prompt for $settings", async ({ settings, ok }) => {
  const dir = mkdtempSync(join(tmpdir(), "ah-qwen-check-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "check.yaml");
  writeFileSync(script, `${settings}\nturns: []\n`);
  const qwen = resolveProfile("qwen", { configured: [], find: () => "qwen" });
  let connection: AgentConnection | undefined;
  const check = await verifyProfile(
    { ...qwen, command: [process.execPath, MOCK_BIN, "--script", script] },
    {
      start: async (profile, options) => {
        connection = await startAgent(profile, options);
        // Other diagnostics must not mask a rejected mode or reach the verification result.
        vi.spyOn(connection, "stderr").mockReturnValue(["login required: unrelated diagnostic"]);
        vi.spyOn(connection, "newSession");
        vi.spyOn(connection, "close");
        vi.spyOn(connection, "prompt");
        vi.spyOn(connection, "prepareSession");
        return connection;
      },
    },
  );
  expect(check).toMatchObject({ id: "qwen", ok, needsLogin: false });
  if (!ok) {
    expect(check.error).toContain("approval mode");
    expect(check.error).toContain("default");
    expect(check.error).not.toContain("unrelated diagnostic");
  }
  expect(connection?.newSession).toHaveBeenCalledOnce();
  expect(connection?.close).toHaveBeenCalledOnce();
  expect(connection?.prompt).not.toHaveBeenCalled();
  expect(connection?.prepareSession).not.toHaveBeenCalled();
});
