// Run only as a child of workspace.e2e.test.ts. The interrupted cases exit
// without Herd.stop so the next process gets the leftover database and copy.
import { execFileSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { Herd } from "../../src/herd.ts";

const [, , home, first, link, step, subdir] = process.argv;
if (!home || !first || !link || !step) throw new Error("Missing test folders");
const agent = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const script = join(home, "task.yaml");
writeFileSync(script, 'turns:\n  - - message: "Ready"\n    - end_turn: end_turn\n');
let reopening = false;
const herd = new Herd({
  home,
  userHome: home,
  channel: new FakeChannel("owner"),
  binding: { channelId: "fake", ownerId: "owner", data: {} },
  mode: "assist",
  profiles: [
    {
      id: "mock",
      name: "Mock",
      command: [process.execPath, agent, "--script", script],
      env: {},
      exporter: null,
    },
  ],
  agentModels: {
    list: () => [{ ref: "test/mock", agents: ["mock"] }],
    launchFor: () => {
      if (reopening) {
        herd.board.changed();
        process.exit(0);
      }
      return { env: {} };
    },
  },
});
await herd.start();
const { taskId, turn } = await herd.startTask("mock", join(link, subdir ?? ""), "Update settings");
await turn;
const root = herd.store.task(taskId)?.workspace?.root;
if (!root) throw new Error("Missing task copy");
writeFileSync(join(root, "src", "settings.txt"), "from-old-copy\n");
if (step === "cleanup") {
  writeFileSync(join(root, "src", "conflict.txt"), "task\n");
  writeFileSync(join(first, "src", "conflict.txt"), "owner\n");
  process.exit(0);
}
await herd.endTask(taskId, "Done");
if (step === "direct") {
  await herd.stop();
  process.exit(0);
}
if (step !== "replace") throw new Error("Unknown recovery test");
unlinkSync(link);
execFileSync("git", ["worktree", "add", "--detach", "-q", link], { cwd: first });
reopening = true;
await herd.promptTask(taskId, "Continue");
throw new Error("Expected to stop before the reopen marker");
