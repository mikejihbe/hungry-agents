/** A minimal MCP server that records whether a harness started it and asked for its tools. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.argv[2];
const log = (line: string): void => {
  try {
    if (logFile) appendFileSync(logFile, `${line}\n`);
  } catch {
    // a sandbox may forbid the write
  }
};

log("started");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: { protocolVersion?: string } };
  log(msg.method ?? "response");
  if (msg.id === undefined) return;
  const reply =
    msg.method === "initialize"
      ? { result: { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "hungry-smoke", version: "1" } } }
      : msg.method === "tools/list"
        ? { result: { tools: [{ name: "smoke_probe", description: "Does nothing", inputSchema: { type: "object" } }] } }
        : msg.method === "ping"
          ? { result: {} }
          : { error: { code: -32601, message: "Method not found" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...reply }) + "\n");
});
