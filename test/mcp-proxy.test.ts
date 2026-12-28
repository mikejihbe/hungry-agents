import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { signIn } from "../src/mcp/oauth.js";
import { tempDir } from "./helpers.js";

/** An OAuth MCP server whose refresh tokens work once, like a strict real one. */
async function fakeServer() {
  let issued = 0;
  let refreshes = 0;
  let live = "";
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url!, base);
    const json = (status: number, value: unknown, headers = {}) =>
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value));
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
    }
    if (url.pathname.startsWith("/.well-known/")) {
      return json(200, {
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`, response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/register") return json(201, { ...JSON.parse(body), client_id: "c" });
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "refresh_token") {
        if (form.get("refresh_token") !== live) return json(400, { error: "invalid_grant" });
        refreshes++;
      }
      live = `r${++issued}`;
      return json(200, { access_token: `a${issued}`, token_type: "Bearer", refresh_token: live, expires_in: 3600 });
    }
    if (req.headers.authorization !== `Bearer a${issued}`) {
      return json(401, {}, { "www-authenticate": "Bearer" });
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    const msg = JSON.parse(body);
    if (msg.id === undefined) return res.writeHead(202).end();
    const result = msg.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "f", version: "1" } }
      : { tools: [{ name: "t", inputSchema: { type: "object" } }] };
    return json(200, { jsonrpc: "2.0", id: msg.id, result });
  };
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { url, server, refreshes: () => refreshes };
}

function listTools(url: string, dir: string): Promise<string> {
  const child = spawn(process.execPath, ["dist/mcp-proxy.mjs", "serve", url], {
    env: { ...process.env, HUNGRY_AGENTS_MCP_AUTH_DIR: dir, HUNGRY_AGENTS_MCP_NO_BROWSER: "1" },
  });
  let out = "";
  child.stdout.on("data", (d) => {
    out += d;
    if (out.includes('"id":2')) child.stdin.end();
  });
  child.stdin.write(
    [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ].map((m) => JSON.stringify(m)).join("\n") + "\n",
  );
  return new Promise((r) => child.on("close", () => r(out)));
}

test("one sign-in serves many proxies, with a single refresh when it expires", { timeout: 30_000 }, async () => {
  const fake = await fakeServer();
  const dir = tempDir();
  try {
    assert.match(await listTools(fake.url, dir), /Sign-in needed/);
    await signIn(fake.url, dir, (authUrl) => {
      const back = new URL(authUrl.searchParams.get("redirect_uri")!);
      back.searchParams.set("code", "x");
      back.searchParams.set("state", authUrl.searchParams.get("state")!);
      void fetch(back);
    });
    const file = join(dir, readdirSync(dir)[0]!);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(await listTools(fake.url, dir), /"name":"t"/);

    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), expires_at_ms: Date.now() }));
    for (const out of await Promise.all([1, 2, 3, 4].map(() => listTools(fake.url, dir)))) {
      assert.match(out, /"name":"t"/);
    }
    assert.equal(fake.refreshes(), 1);
  } finally {
    fake.server.closeAllConnections();
    fake.server.close();
  }
});
