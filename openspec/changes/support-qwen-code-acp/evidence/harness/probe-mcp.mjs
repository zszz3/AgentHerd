// A stdio MCP server with one tool, `probe_echo`. qualify-qwen-code.ts passes it at `session/new`
// to check that a session reaches an MCP server the client supplies, the way AgentHerd passes its
// `agentherd` server. Every request is appended to the log file named as argv[2].
// Evidence only, not shipped.

import { appendFileSync } from "node:fs";

const log = process.argv[2];
let rest = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rest += chunk;
  let nl = rest.indexOf("\n");
  while (nl >= 0) {
    const line = rest.slice(0, nl).trim();
    rest = rest.slice(nl + 1);
    nl = rest.indexOf("\n");
    if (line !== "") handle(line);
  }
});

function send(payload) {
  if (!process.stdout.destroyed) process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function handle(line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (log !== undefined) appendFileSync(log, `${new Date().toISOString()} ${String(msg.method)}\n`);
  if (msg.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  if (msg.method === "initialize") {
    reply({
      protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "probe", version: "0" },
    });
  } else if (msg.method === "ping") {
    reply({});
  } else if (msg.method === "tools/list") {
    reply({
      tools: [
        {
          name: "probe_echo",
          description: "Returns probe:<text>.",
          inputSchema: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
          },
        },
      ],
    });
  } else if (msg.method === "tools/call") {
    if (msg.params?.name !== "probe_echo") {
      fail(-32602, `unknown tool ${msg.params?.name}`);
      return;
    }
    reply({ content: [{ type: "text", text: `probe:${msg.params?.arguments?.text ?? ""}` }] });
  } else {
    fail(-32601, `unknown method ${String(msg.method)}`);
  }
}
