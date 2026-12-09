// Where AgentHerd's Qwen Code tasks keep their notes (ADR 0115). Qwen Code writes "auto-memory"
// notes on its own after a turn, habits of the owner included, under its own `~/.qwen`. A task
// text sent from AgentHerd would so change the owner's interactive Qwen Code sessions. The
// variable moves the notes, and nothing else: the model stays the one of `~/.qwen/settings.json`.

import { join } from "node:path";

export const QWEN_MEMORY_ENV = "QWEN_CODE_MEMORY_BASE_DIR";

/** `env` with QWEN_CODE_MEMORY_BASE_DIR at `<home>/run/qwen`. */
export function withQwenMemory(home: string, env: Record<string, string>): Record<string, string> {
  return { ...env, [QWEN_MEMORY_ENV]: join(home, "run", "qwen") };
}
