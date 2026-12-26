/** A harness talks stdio to this; it talks signed-in HTTP to the real server. */
import { appendFileSync } from "node:fs";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { SharedOAuth, SignInRequired } from "./oauth.js";
import { startSignIn } from "./registry.js";

export async function runProxy(serverUrl: string, authDir: string, logFile?: string): Promise<void> {
  const oauth = new SharedOAuth(serverUrl, authDir);
  // Method names and counts only: never message bodies or tokens.
  const log = (line: string): void => {
    if (!logFile) return;
    try {
      appendFileSync(logFile, `${line}\n`);
    } catch {
      // a sandbox may forbid the write
    }
  };
  const local = new StdioServerTransport();
  const remote = new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: oauth });

  remote.onmessage = (message: JSONRPCMessage) => {
    const result = (message as { result?: { protocolVersion?: string; tools?: unknown[] } }).result;
    if (result?.protocolVersion) remote.setProtocolVersion(result.protocolVersion);
    if (result?.tools) log(`tools=${result.tools.length}`);
    void local.send(message);
  };
  remote.onerror = (err) => log(`remote error: ${err.message}`);

  // Kept in order: a server must see `initialized` before the requests after it.
  let queue = Promise.resolve();
  local.onmessage = (message: JSONRPCMessage) => {
    const { method, id } = message as { method?: string; id?: string | number };
    log(method ?? "response");
    queue = queue.then(async () => {
      // A newer protocol's opening probe: decline it so the client uses `initialize`.
      if (method === "server/discover" && id !== undefined) {
        await local.send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
        return;
      }
      try {
        await oauth.refreshIfExpiring();
        await remote.send(message);
      } catch (err) {
        let reason = err instanceof Error ? err.message : String(err);
        if (err instanceof SignInRequired && startSignIn(serverUrl, authDir)) {
          reason += " A browser window is opening: approve it, then restart this session.";
        }
        log(`failed ${method}: ${reason.slice(0, 200)}`);
        if (method && id !== undefined) {
          await local.send({ jsonrpc: "2.0", id, error: { code: -32000, message: reason } });
        }
      }
    });
  };
  process.stdin.on("end", () => void queue.then(() => remote.close()).then(() => process.exit(0)));
  await remote.start();
  await local.start();
  log("started");
}
