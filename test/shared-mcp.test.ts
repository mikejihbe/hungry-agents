import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseMcpAdd } from "../src/mcp/add-args.js";
import { saveSharedMcp, syncAgyMcp, syncGrokMcp } from "../src/mcp/shared.js";
import { resolveHungryPaths } from "../src/paths.js";
import { isMcpAdd, mcpAddNotice } from "../src/shims/mcp-notice.js";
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
  assert.match(run(...add).stdout, /added: web/);
  assert.match(run(...add).stdout, /unchanged/);
  assert.match(run("add", "web", "--url", "https://other.invalid").stderr, /--force/);
  assert.doesNotMatch(run("list", "--json").stdout, /sekrit/);
  assert.match(run("remove", "web").stdout, /removed: web/);
  assert.match(run("remove", "web").stdout, /unchanged/);
});

test("the shim notice offers the shared command without echoing secrets", () => {
  const argv = ["mcp", "add", "--transport", "http", "linear", "https://example.invalid/mcp"];
  assert.equal(isMcpAdd(argv), true);
  assert.equal(isMcpAdd(["mcp", "list"]), false);
  assert.match(mcpAddNotice("claude", argv), /hungry-agents mcp add --transport http linear https/);
  assert.doesNotMatch(mcpAddNotice("claude", [...argv, "-H", "Authorization: sekrit"]), /sekrit/);
});

test("the shim prints the notice after a successful mcp add", { skip: process.platform === "win32" }, () => {
  const s = sandbox();
  const bin = join(s.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const out = spawnSync(process.execPath, ["dist/shim.mjs", "--shim-cli", "claude", "--", "mcp", "add", "a", "https://example.invalid"], {
    encoding: "utf8",
    env: { ...process.env, ...s.env, HUNGRY_AGENTS_SHIM_DEPTH: "0", PATH: `${bin}:/usr/bin:/bin` },
  });
  assert.equal(out.status, 0);
  assert.match(out.stderr, /hungry-agents mcp add a https:\/\/example\.invalid/);
});
