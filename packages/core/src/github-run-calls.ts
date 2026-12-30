// One live ACP prompt, and one typed JSON-RPC id per authenticated relay socket.
export const READ_RUN = "GITHUB_ACTIONS_READ_RUN";
export const RUN_UNAVAILABLE = "RUN_UNAVAILABLE";

export interface RunCall {
  taskId: string;
  runId: number;
  signal: AbortSignal;
  current(): boolean;
}

export type RunResultText = { text: string; error?: true };

type CallId = string | number;
function validId(value: unknown): value is CallId {
  return typeof value === "string" || Number.isSafeInteger(value);
}

export class GitHubRunCalls {
  private readonly turns = new Map<string, AbortController>();
  private readonly running = new WeakMap<AbortController, Set<number>>();
  // Keep spent ids for the socket lifetime. A replay cannot renew a cancelled call.
  private readonly sockets = new WeakMap<AbortSignal, Map<CallId, AbortController | null>>();

  begin(taskId: string): () => void {
    this.end(taskId);
    const turn = new AbortController();
    this.turns.set(taskId, turn);
    return () => {
      if (this.turns.get(taskId) === turn) this.end(taskId);
    };
  }

  active(taskId: string): boolean {
    return this.turns.has(taskId);
  }

  end(taskId: string): void {
    const turn = this.turns.get(taskId);
    this.turns.delete(taskId);
    turn?.abort();
  }

  cancel(socket: AbortSignal, id: unknown, reason: unknown): void {
    if (!validId(id)) return;
    const timeout = typeof reason === "string" && /time(?:d\s*)?out|deadline/i.test(reason);
    this.sockets
      .get(socket)
      ?.get(id)
      ?.abort(timeout ? "expired" : "cancelled");
  }

  async request(
    taskId: string,
    socket: AbortSignal | undefined,
    id: unknown,
    input: Record<string, unknown>,
    ready: () => boolean,
    read?: (call: RunCall) => Promise<RunResultText>,
  ): Promise<RunResultText> {
    const blocked = { text: RUN_UNAVAILABLE, error: true as const };
    const turn = this.turns.get(taskId);
    if (!read || !socket || socket.aborted || !turn || !validId(id)) return blocked;
    const args = input.args;
    if (
      Object.keys(input).length !== 2 ||
      !args ||
      typeof args !== "object" ||
      Array.isArray(args) ||
      Object.keys(args).length !== 1 ||
      !("run_id" in args) ||
      typeof args.run_id !== "number" ||
      !Number.isSafeInteger(args.run_id) ||
      args.run_id < 1
    )
      return { text: "INVALID_RUN_ID", error: true };
    const calls = this.sockets.get(socket) ?? new Map<CallId, AbortController | null>();
    if (calls.has(id) || calls.size >= 4096) return blocked;
    const running = this.running.get(turn) ?? new Set<number>();
    if (running.has(args.run_id)) return blocked;
    this.running.set(turn, running);
    running.add(args.run_id);
    this.sockets.set(socket, calls);
    const call = new AbortController();
    calls.set(id, call);
    const signal = AbortSignal.any([turn.signal, socket, call.signal]);
    const current = () => !signal.aborted && calls.get(id) === call && ready();
    try {
      if (!current()) return blocked;
      return await read({ taskId, runId: args.run_id, signal, current });
    } catch {
      return blocked;
    } finally {
      running.delete(args.run_id);
      calls.set(id, null);
    }
  }
}
