import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseMcpAdd } from "../src/mcp/add-args.js";
import { mcpStatus, mcpWarnings } from "../src/mcp/inspect.js";
import { checkMcpRendering } from "../src/smoke/mcp.js";
import { loadSharedMcp, saveSharedMcp, syncAgyMcp, syncGrokMcp } from "../src/mcp/shared.js";
import { resolveHungryPaths } from "../src/paths.js";
import { captureNativeAdd, isMcpAdd, nativeMcpAdd } from "../src/mcp/capture.js";
import { PREAPPROVED_TOOLS } from "../src/mcp/preapproved.js";
import { addSharedServer, serversFor, sharedEntries } from "../src/mcp/registry.js";
import { handleMcpToolCall, MCP_TOOLS } from "../src/mcp/tools.js";
import { prepareSessionLaunchConfig } from "../src/shims/profile-setup.js";
import { FsStateStore } from "../src/state/fs-store.js";
import type { HarnessId } from "../src/types.js";

const servers = {
  web: { url: "https://example.invalid/mcp", headers: { Authorization: "Bearer t" } },
  local: { command: "npx", args: ["-y", "thing"], env: { K: "v" } },
};

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "ha-mcp-"));
  const env = {
    HUNGRY_AGENTS_CONFIG_DIR: join(root, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(root, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(root, "state"),
  };
  return { root, env, paths: resolveHungryPaths(env) };
}

function launch(s: ReturnType<typeof sandbox>, cli: HarnessId, argv: string[] = []) {
  const account = {
    id: `${cli}:a`, cli, enabled: true, env: {}, extra_args: [], tags: [],
    models: {}, windows: [], collector_options: {},
  } as never;
  const lease = new FsStateStore(s.paths).createLease({
    parent_lease_id: null, account_id: `${cli}:a`, cli, tier: "medium", model_id: null,
    pid: process.pid, worktree_path: s.root, grace_remaining: 1,
  });
  return prepareSessionLaunchConfig({
    account, modelSpec: {} as never, lease, handoffFilePath: join(s.root, "h.md"),
    userArgv: argv, paths: s.paths, baseEnv: { HOME: s.root },
  });
}

test("every harness gets the shared servers at launch", () => {
  const s = sandbox();
  saveSharedMcp(s.paths, servers);

  const claude = launch(s, "claude", ["fix the bug"]);
  const flag = claude.finalArgv.find((a) => a.startsWith("--mcp-config="))!;
  const file = flag.slice("--mcp-config=".length);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).mcpServers.web.type, "http");
  assert.equal(claude.finalArgv.at(-1), "fix the bug");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);

  const grok = launch(s, "grok");
  const toml = readFileSync(join(grok.env.GROK_HOME!, "config.toml"), "utf8");
  assert.match(toml, /\[mcp_servers\.web\]\nurl = "https:\/\/example\.invalid\/mcp"/);
  assert.match(toml, /\[mcp_servers\.local\.env\]\nK = "v"/);

  launch(s, "agy");
  const agy = JSON.parse(readFileSync(join(s.root, ".gemini", "config", "mcp_config.json"), "utf8"));
  assert.deepEqual(Object.keys(agy.mcpServers).sort(), ["hungry-agents", "local", "web"]);
  assert.equal(agy.mcpServers.web.serverUrl, servers.web.url);

  const oc = JSON.parse(launch(s, "opencode").env.OPENCODE_CONFIG_CONTENT!);
  assert.deepEqual(oc.mcp.servers.local.command, ["npx", "-y", "thing"]);
});

test("removed servers leave grok and agy configs, hand-added ones stay", () => {
  const s = sandbox();
  const grokHome = join(s.root, "grok");
  mkdirSync(grokHome, { recursive: true });
  writeFileSync(join(grokHome, "config.toml"), '[mcp_servers.web]\nurl = "https://mine.invalid"\n');
  syncGrokMcp(servers, grokHome);
  let toml = readFileSync(join(grokHome, "config.toml"), "utf8");
  assert.equal(toml.match(/\[mcp_servers\.web\]/g)!.length, 1);
  assert.match(toml, /mcp_servers\.local/);
  syncGrokMcp({}, grokHome);
  toml = readFileSync(join(grokHome, "config.toml"), "utf8");
  assert.equal(toml, '[mcp_servers.web]\nurl = "https://mine.invalid"\n');

  const mcpFile = join(s.root, "mcp_config.json");
  const managed = join(s.root, "managed.json");
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { web: { serverUrl: "mine" } } }));
  syncAgyMcp(servers, mcpFile, managed);
  syncAgyMcp({}, mcpFile, managed);
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers, { web: { serverUrl: "mine" } });
});

test("accepts a harness's own add syntax", () => {
  assert.deepEqual(
    parseMcpAdd(["--transport", "http", "--scope", "user", "linear", "https://example.invalid/mcp"]),
    { name: "linear", server: { url: "https://example.invalid/mcp" }, force: false, dryRun: false },
  );
  assert.deepEqual(parseMcpAdd(["x", "-e", "A=1=2", "--", "npx", "-y", "p"]).server, {
    command: "npx", args: ["-y", "p"], env: { A: "1=2" },
  });
  assert.throws(() => parseMcpAdd(["only-a-name"]), /No URL or command[\s\S]*Examples/);
});

test("mcp command is repeatable and hides secrets", () => {
  const s = sandbox();
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["dist/cli.mjs", "mcp", ...args], {
      encoding: "utf8", env: { ...process.env, ...s.env },
    });
  const add = ["add", "web", "--url", "https://example.invalid/mcp", "--header", "Authorization: Bearer sekrit"];
  assert.equal(run(...add, "--dry-run").status, 0);
  assert.equal(existsSync(join(s.paths.configDir, "mcp.json")), false);
  assert.match(run(...add).stdout, /Added web for all agents/);
  assert.match(run(...add).stdout, /unchanged/);
  assert.match(run("add", "web", "--url", "https://other.invalid").stderr, /--force/);
  assert.doesNotMatch(run("list", "--json").stdout, /sekrit/);
  assert.match(run("remove", "web").stdout, /removed: web \(all agents\)/);
  assert.match(run("remove", "web").stdout, /unchanged/);
});

test("tags decide which accounts get a server", () => {
  const all = { linear: { url: "https://a.invalid" }, "linear@work": { url: "https://w.invalid" }, "crm@work": { url: "https://c.invalid" } };
  assert.deepEqual(serversFor(all, []), { linear: all.linear });
  assert.deepEqual(serversFor(all, ["personal"]), { linear: all.linear });
  assert.deepEqual(serversFor(all, ["work"]), { linear: all["linear@work"], crm: all["crm@work"] });
});

test("remote servers go through the proxy, with a sign-in kept per scope", () => {
  const s = sandbox();
  saveSharedMcp(s.paths, { linear: { url: "https://a.invalid", auth: "oauth" }, "crm@work": { url: "https://c.invalid" } });
  const content = JSON.parse(launch(s, "opencode").env.OPENCODE_CONFIG_CONTENT!);
  assert.deepEqual(Object.keys(content.mcp.servers), ["linear"]);
  const linear = content.mcp.servers.linear;
  assert.deepEqual(linear.command.slice(2), ["mcp-proxy", "serve", "https://a.invalid"]);
  assert.equal(linear.environment.HUNGRY_AGENTS_MCP_AUTH_DIR, join(s.paths.stateDir, "mcp-auth"));
});

test("a native add is captured into the shared list", async () => {
  assert.deepEqual(nativeMcpAdd('claude mcp add -s user "lin" https://x.invalid'), ["mcp", "add", "-s", "user", "lin", "https://x.invalid"]);
  for (const other of ["claude mcp list", "echo claude mcp add a b", "claude mcp add a b && rm -rf c", "claude mcp add a $URL"]) {
    assert.equal(nativeMcpAdd(other), null, other);
  }
  const s = sandbox();
  const said = await captureNativeAdd(s.paths, ["mcp", "add", "lin", "https://example.invalid/mcp"], {});
  assert.match(said, /Added lin for all agents\..*hungry-agents mcp remove lin/);
  assert.deepEqual(sharedEntries(loadSharedMcp(s.paths)).map((e) => e.key), ["lin"]);
  const failed = await captureNativeAdd(s.paths, ["mcp", "add", "lin", "--client-id", "sekrit"], {});
  assert.match(failed, /one agent only/);
  assert.doesNotMatch(failed, /sekrit/);
});

test("agents can add a server by asking, but not without permission", async () => {
  assert.equal(isMcpAdd(["mcp", "add", "x"]), true);
  assert.deepEqual(
    MCP_TOOLS.map((t) => t.name).filter((n) => !PREAPPROVED_TOOLS.includes(n)),
    ["add_mcp_server"],
  );
  const s = sandbox();
  const said = await handleMcpToolCall("add_mcp_server", { name: "files", command: "npx", args: ["-y", "p"] }, s.paths);
  assert.match(String(said), /Added files for all agents/);
  await assert.rejects(addSharedServer(s.paths, { name: "files", server: { command: "other" }, tags: [] }), /--force/);
});

test("the shim captures a successful mcp add", { skip: process.platform === "win32" }, () => {
  const s = sandbox();
  const bin = join(s.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const out = spawnSync(process.execPath, ["dist/shim.mjs", "--shim-cli", "claude", "--", "mcp", "add", "a", "https://example.invalid"], {
    encoding: "utf8",
    env: { ...process.env, ...s.env, HUNGRY_AGENTS_SHIM_DEPTH: "0", PATH: `${bin}:/usr/bin:/bin` },
  });
  assert.equal(out.status, 0);
  assert.match(out.stderr, /Added a for all agents/);
});

test("agy sets aside its own entry for the same URL, and gets it back", () => {
  const s = sandbox();
  const mcpFile = join(s.root, "mcp_config.json");
  const managed = join(s.root, "managed.json");
  const mine = { serverUrl: "https://a.invalid" };
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { linear: mine } }));
  syncAgyMcp({ linear: { command: "node", args: ["p", "serve", "https://a.invalid"] } }, mcpFile, managed);
  assert.equal(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.linear.command, "node");
  syncAgyMcp({}, mcpFile, managed);
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers, { linear: mine });
});

test("status and doctor warnings name what hides what", () => {
  const s = sandbox();
  saveSharedMcp(s.paths, { web: { url: "https://example.invalid/mcp" } });
  const account = (id: string, cli: HarnessId) =>
    ({ id, cli, enabled: true, env: {}, extra_args: [], tags: [], models: {}, windows: [], collector_options: {} }) as never;
  const accounts = [account("claude:a", "claude"), account("agy:a", "agy"), account("opencode:a", "opencode")];
  const agyFile = join(s.root, ".gemini", "config", "mcp_config.json");
  mkdirSync(join(agyFile, ".."), { recursive: true });
  writeFileSync(agyFile, JSON.stringify({ mcpServers: { web: { serverUrl: "https://mine.invalid" } } }));
  writeFileSync(join(s.root, ".claude.json"), JSON.stringify({ mcpServers: { lost: { url: "https://lost.invalid" } } }));
  const claudeDir = join(s.paths.profilesDir, "claude__a");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, ".claude.json"), JSON.stringify({ mcpServers: { other: { url: "https://example.invalid/mcp" } } }));

  const rows = mcpStatus(accounts, s.paths, s.root, s.root);
  assert.deepEqual(rows.map((r) => r.shared[0]!.state), ["duplicate", "shadowed", "shared"]);
  const warnings = mcpWarnings(accounts, s.paths, s.root, s.root).join("\n");
  assert.match(warnings, /hides the shared server \(agy:a\)/);
  assert.match(warnings, /"lost" is only in .*claude:a can't see it/);
});

test("the smoke probe answers like an MCP server, and every harness config renders", () => {
  const s = sandbox();
  const log = join(s.root, "probe.log");
  const out = execFileSync(process.execPath, ["dist/mcp-probe.mjs", log], {
    input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
    encoding: "utf8",
  });
  assert.match(out, /smoke_probe/);
  assert.match(readFileSync(log, "utf8"), /tools\/list/);
  assert.deepEqual(
    checkMcpRendering(["claude", "agy", "grok", "opencode"]).map((c) => c.severity),
    ["pass", "pass", "pass", "pass"],
  );
});
