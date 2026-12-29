import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type McpAddArgs, parseMcpAdd } from "../src/mcp/add-args.js";
import { mcpStatus, mcpWarnings } from "../src/mcp/inspect.js";
import { checkMcpRendering } from "../src/smoke/mcp.js";
import { parse } from "smol-toml";
import { loadSharedMcp, saveSharedMcp, syncAgyMcp, syncGrokMcp } from "../src/mcp/shared.js";
import { captureNativeAdd, nativeMcpAdd } from "../src/mcp/capture.js";
import { PREAPPROVED_TOOLS } from "../src/mcp/preapproved.js";
import { addSharedServer, serversFor, sharedEntries } from "../src/mcp/registry.js";
import { handleMcpToolCall, MCP_TOOLS } from "../src/mcp/tools.js";
import { prepareSessionLaunchConfig } from "../src/launch/profile-setup.js";
import type { HarnessId } from "../src/types.js";
import { type Sandbox, sandbox, writeJson } from "./helpers.js";

const servers = {
  web: { url: "https://example.invalid/mcp", headers: { Authorization: "Bearer t" } },
  local: { command: "npx", args: ["-y", "thing"], env: { K: "v" } },
};

function launch(s: Sandbox, cli: HarnessId, argv: string[] = []) {
  const account = s.account(`${cli}:a`);
  return prepareSessionLaunchConfig({
    account,
    modelSpec: account.models.medium!,
    lease: s.lease(account.id),
    handoffFilePath: join(s.tmp, "h.md"),
    userArgv: argv,
    paths: s.paths,
    baseEnv: { HOME: s.tmp },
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
  const toml = readFileSync(join(grok.env["GROK_HOME"]!, "config.toml"), "utf8");
  assert.match(toml, /\[mcp_servers\.web\]\nurl = "https:\/\/example\.invalid\/mcp"/);
  assert.match(toml, /\[mcp_servers\.local\.env\]\nK = "v"/);

  launch(s, "agy");
  const agy = JSON.parse(readFileSync(join(s.tmp, ".gemini", "config", "mcp_config.json"), "utf8"));
  assert.deepEqual(Object.keys(agy.mcpServers).sort(), ["hungry-agents", "local", "web"]);
  assert.equal(agy.mcpServers.web.serverUrl, servers.web.url);

  const oc = JSON.parse(launch(s, "opencode").env["OPENCODE_CONFIG_CONTENT"]!);
  assert.deepEqual(oc.mcp.servers.local.command, ["npx", "-y", "thing"]);
});

test("removed servers leave grok and agy configs, hand-added ones stay", () => {
  const s = sandbox();
  const grokHome = join(s.tmp, "grok");
  mkdirSync(grokHome, { recursive: true });
  writeFileSync(join(grokHome, "config.toml"), '[mcp_servers.web]\nurl = "https://mine.invalid"\n');
  syncGrokMcp(servers, grokHome);
  let toml = readFileSync(join(grokHome, "config.toml"), "utf8");
  assert.equal(toml.match(/\[mcp_servers\.web\]/g)!.length, 1);
  assert.match(toml, /mcp_servers\.local/);
  syncGrokMcp({}, grokHome);
  toml = readFileSync(join(grokHome, "config.toml"), "utf8");
  assert.equal(toml, '[mcp_servers.web]\nurl = "https://mine.invalid"\n');

  const mcpFile = join(s.tmp, "mcp_config.json");
  const managed = join(s.tmp, "managed.json");
  writeFileSync(mcpFile, JSON.stringify({ mcpServers: { web: { serverUrl: "mine" } } }));
  syncAgyMcp(servers, mcpFile, managed);
  syncAgyMcp({}, mcpFile, managed);
  assert.deepEqual(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers, { web: { serverUrl: "mine" } });
});

test("grok saving its config drops our comments, and we still own what we wrote", () => {
  const s = sandbox();
  const grokHome = join(s.tmp, "grok");
  const file = join(grokHome, "config.toml");
  mkdirSync(grokHome, { recursive: true });
  const uncomment = () => writeFileSync(file, readFileSync(file, "utf8").replace(/^#.*\n/gm, ""));
  const read = () => readFileSync(file, "utf8");
  // Left by a version that kept no record: the sign-in folder shows it is ours.
  writeFileSync(file, '[mcp_servers.mine]\ncommand = "m"\n\n[mcp_servers.old]\ncommand = "p"\n\n[mcp_servers.old.env]\nHUNGRY_AGENTS_MCP_AUTH_DIR = "/a"\n');
  syncGrokMcp(servers, grokHome);
  assert.doesNotMatch(read(), /mcp_servers\.old/);
  uncomment();

  syncGrokMcp({ ...servers, web: { url: "https://moved.invalid" } }, grokHome);
  assert.match(read(), /moved\.invalid/);
  assert.equal(read().match(/\[mcp_servers\.web\]/g)!.length, 1);
  uncomment();

  syncGrokMcp({}, grokHome);
  assert.deepEqual(Object.keys((parse(read()) as { mcp_servers: object }).mcp_servers), ["mine"]);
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

test("reads every add flag, and says what is wrong with a bad one", () => {
  const url = "https://example.invalid/mcp";
  const accepted: [argv: string[], Partial<McpAddArgs>][] = [
    [["a", `--url=${url}`, "--force", "--dry-run", "--global"], { server: { url }, force: true, dryRun: true }],
    [["a", url, "-t", "sse"], { server: { url, transport: "sse" } }],
    [["a", url, "-H", "K=v", "--header", "Host: h:1", "-e", "A=1"], { server: { url, headers: { K: "v", Host: "h:1" } } }],
    [["a", "npx", "-H", "K: v", "--", "-y"], { server: { command: "npx", args: ["-y"] } }],
    [["a", url, "--tags", "work, Home"], { server: { url }, tags: ["home", "work"] }],
    [["a", url, "--tags", "none"], { server: { url }, tags: [] }],
  ];
  for (const [argv, expected] of accepted) {
    assert.deepEqual(parseMcpAdd(argv), { name: "a", force: false, dryRun: false, ...expected }, argv.join(" "));
  }
  for (const [argv, why] of [
    [[], /No server name/],
    [["a", "--url"], /--url needs a value/],
    [["a", url, "--header", "nothing"], /takes "Name: value"/],
    [["a", "npx", "--env", "A"], /takes KEY=value/],
    [["a", url, "--bogus"], /Unknown option --bogus/],
    [["a", url, "-t", "carrier-pigeon"], /Unknown transport "carrier-pigeon"/],
    [["a b", url], /may only use letters/],
    [["hungry-agents", url], /reserved/],
    [["a", "npx", "--url", url], /not both/],
  ] as const) {
    assert.throws(() => parseMcpAdd([...argv]), why, argv.join(" "));
  }
});

test("mcp command is repeatable and hides secrets", () => {
  const s = sandbox();
  const run = (...args: string[]) => s.cli("mcp", ...args);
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
  const content = JSON.parse(launch(s, "opencode").env["OPENCODE_CONFIG_CONTENT"]!);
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
  assert.deepEqual(
    MCP_TOOLS.map((t) => t.name).filter((n) => !PREAPPROVED_TOOLS.includes(n)),
    ["add_mcp_server"],
  );
  const s = sandbox();
  const said = await handleMcpToolCall("add_mcp_server", { name: "files", command: "npx", args: ["-y", "p"] }, s.paths);
  assert.match(String(said), /Added files for all agents/);
  await assert.rejects(addSharedServer(s.paths, { name: "files", server: { command: "other" }, tags: [] }), /--force/);
});

test("agy sets aside its own entry for the same URL, and gets it back", () => {
  const s = sandbox();
  const mcpFile = join(s.tmp, "mcp_config.json");
  const managed = join(s.tmp, "managed.json");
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
  const accounts = ["claude:a", "agy:a", "opencode:a"].map((id) => s.account(id));
  const servers = (file: string, mcpServers: object) => writeJson(file, { mcpServers });
  servers(join(s.tmp, ".gemini", "config", "mcp_config.json"), { web: { serverUrl: "https://mine.invalid" } });
  servers(join(s.tmp, ".claude.json"), { lost: { url: "https://lost.invalid" } });
  servers(join(s.paths.profilesDir, "claude__a", ".claude.json"), { other: { url: "https://example.invalid/mcp" } });

  const rows = mcpStatus(accounts, s.paths, s.tmp, s.tmp);
  assert.deepEqual(rows.map((r) => r.shared[0]!.state), ["duplicate", "shadowed", "shared"]);
  const warnings = mcpWarnings(accounts, s.paths, s.tmp, s.tmp).join("\n");
  assert.match(warnings, /hides the shared server \(agy:a\)/);
  assert.match(warnings, /"lost" is only in .*claude:a can't see it/);
});

test("the smoke probe answers like an MCP server, and every harness config renders", () => {
  const s = sandbox();
  const log = join(s.tmp, "probe.log");
  const out = execFileSync(process.execPath, ["dist/mcp-probe.mjs", log], {
    input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
    encoding: "utf8",
  });
  assert.match(out, /smoke_probe/);
  assert.match(readFileSync(log, "utf8"), /tools\/list/);
  assert.deepEqual(
    checkMcpRendering(["claude", "agy", "grok", "opencode", "codex"]).map((c) => c.severity),
    ["pass", "pass", "pass", "pass", "pass"],
  );
});
