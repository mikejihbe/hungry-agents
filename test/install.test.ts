import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runInstall, runUninstall } from "../src/cli/installer.js";
import { runDoctor } from "../src/smoke/doctor.js";
import { saveSharedMcp } from "../src/mcp/shared.js";
import { type Sandbox, sandbox, withEnv, writeJson } from "./helpers.js";

/**
 * As `claude:work` it edits a file and uses tools until its quota runs out; as `claude:personal` it finishes the job.
 */
const FAKE_CLAUDE = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "auth") process.exit(0);
const account = process.env.HUNGRY_AGENTS_ACCOUNT_ID;
if (account === "claude:personal") {
  writeFileSync("completed.txt", "ACCOUNT=" + account + "\\nHAS_HANDOFF=" + args.join(" ").includes("Automatic Rollover Handoff"));
  process.exit(0);
}
writeFileSync("app.ts", "export const x = 2; // partial edit\\n");
const hook = (event, tool_name, tool_input) =>
  spawnSync(process.execPath, [${JSON.stringify(resolve("dist/hook.mjs"))}, "--harness", "claude", "--event", event], {
    input: JSON.stringify({ hook_event_name: event, tool_name, tool_input }),
  });
for (let i = 0; i < 6; i++) hook("PostToolUse", "Edit");
for (let i = 0; i < 5; i++) hook("PreToolUse", "Bash", { command: "git status" });
process.exit(1);
`;

test("a fresh install onboards accounts purely via CLI commands and rolls over spent leases cleanly", () => {
  const s = sandbox();
  const repo = join(s.tmp, "worktree");
  mkdirSync(repo);
  writeFileSync(join(repo, "app.ts"), "export const x = 1;\n");
  for (const args of [
    ["init", "-b", "main"],
    ["add", "app.ts"],
    ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "initial"],
  ]) {
    execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  }
  s.fakeCli("claude", FAKE_CLAUDE);

  const inRepo = { cwd: repo, encoding: "utf8", env: s.env } as const;
  const cli = (...args: string[]) => {
    const res = spawnSync(process.execPath, [resolve("dist/cli.mjs"), ...args], inRepo);
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  };

  cli("login", "claude", "work", "--no-overage");
  cli("login", "claude", "personal");
  cli("login", "opencode", "studio", "--url", "http://127.0.0.1:11435", "--model", "omlx/Qwen3.5-122B-A10B-4bit");
  cli("config", "set", "warn-at", "84%");
  cli("account", "window", "claude:work", "5h", "--hard-limit", "90%");
  cli("account", "model", "claude:work", "--tier", "max", "--model", "fable", "--effort", "high");
  const studio = join(s.paths.profilesDir, "opencode__studio");
  assert.ok(existsSync(join(studio, "opencode.json")));

  // Work resets first, so it is picked, then passes 90% and hands over to personal.
  cli("set-quota", "claude:work", "5h", "89.6%", "--resets-in", "15m");
  cli("set-quota", "claude:work", "7d", "20%", "--resets-in", "20h");
  cli("set-quota", "claude:personal", "5h", "86%", "--resets-in", "4.5h");
  cli("set-quota", "claude:personal", "7d", "40%", "--resets-in", "80h");
  const result = JSON.parse(
    cli("dispatch", "--cli", "claude", "--tier", "medium", "--prompt", "Finish updating app.ts", "--json"),
  ) as { ok: boolean; attempts: Array<{ account_id: string; exit_code: number; handoff_file?: string | null }> };
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.attempts.map((a) => [a.account_id, a.exit_code]),
    [["claude:work", 75], ["claude:personal", 0]],
  );
  assert.ok(result.attempts[0]!.handoff_file?.includes(join("handoffs", "")));
  assert.ok(!existsSync(join(repo, ".hungry-agents")), "handoffs stay out of the repo");
  assert.equal(readFileSync(join(repo, "completed.txt"), "utf8"), "ACCOUNT=claude:personal\nHAS_HANDOFF=true");

  cli("logout", "opencode:studio", "--purge");
  assert.ok(!existsSync(studio));
});

test("installs the service each system uses", async () => {
  const s = sandbox();
  const calls = join(s.tmp, "calls");
  for (const name of ["systemctl", "launchctl"]) s.fakeCli(name, `#!/bin/sh\necho "${name} $*" >> "${calls}"\n`);
  const install = (platform: NodeJS.Platform) =>
    // Only our stand-ins are on PATH, so no real service manager can be reached.
    withEnv({ PATH: join(s.tmp, "bin") }, () =>
      runInstall(s.paths, { homeDir: s.tmp, platform, linkSkill: false, installDaemon: true }),
    );
  const linux = await install("linux");
  assert.match(readFileSync(join(linux.systemd_unit_dir!, "hungry-agents-poller.service"), "utf8"), /Restart=always/);
  const mac = await install("darwin");
  assert.match(readFileSync(mac.launchd_plist!, "utf8"), /<key>KeepAlive<\/key>\s*<true\/>/);
  if (process.platform !== "win32") {
    assert.match(readFileSync(calls, "utf8"), /systemctl --user enable --now[\s\S]*launchctl bootstrap/);
  }
});

test("uninstall leaves a skill folder the user made", async () => {
  const s = sandbox();
  const skills = ["hungry-agents", "orchestration"].map((name) => join(s.tmp, ".agents", "skills", name));
  for (const dir of skills) mkdirSync(dir, { recursive: true });
  runInstall(s.paths, { homeDir: s.tmp, platform: "linux" });
  await withEnv({ PATH: "" }, () => runUninstall(s.paths, { homeDir: s.tmp }));
  for (const dir of skills) assert.ok(existsSync(dir), dir);
});

const block = (shims: string) =>
  `# >>> hungry-agents initialize >>>\nexport PATH="${shims}:$PATH"\n# <<< hungry-agents initialize <<<\n`;

/** What a 0.4 install left in the home directory. */
function oldInstall(s: Sandbox) {
  const shims = join(s.paths.dataDir, "shims");
  const file = (name: string) => join(s.tmp, name);
  mkdirSync(shims, { recursive: true });
  writeFileSync(join(shims, "claude"), "#!/bin/sh\n");
  mkdirSync(file(".config/fish/conf.d"), { recursive: true });
  writeFileSync(file(".config/fish/conf.d/hungry-agents.fish"), block(shims));
  writeFileSync(file(".zshenv"), block(shims));
  writeFileSync(file(".zshrc"), `a\n\n${block(shims)}b\n`);
  writeFileSync(file(".bashrc"), `mine\n\n${block(shims)}`);
  writeFileSync(file(".profile"), block("/another/install/shims"));
  writeFileSync(file("dotfiles-zprofile"), block(shims));
  symlinkSync(file("dotfiles-zprofile"), file(".zprofile"));
  return { shims, file, read: (name: string) => readFileSync(file(name), "utf8") };
}

for (const [name, run] of [
  ["install", (s: Sandbox) => runInstall(s.paths, { homeDir: s.tmp, linkSkill: false })],
  ["uninstall", (s: Sandbox) => runUninstall(s.paths, { homeDir: s.tmp })],
] as const) {
  test(`${name} removes the PATH shims of an older version`, { skip: process.platform === "win32" }, () => {
    const s = sandbox();
    const { shims, file, read } = oldInstall(s);
    const warned = () => runDoctor(s.paths).checks.some((c) => c.name === "old_shims");
    assert.equal(warned(), true);
    run(s);
    assert.equal(warned(), false);
    assert.ok(!existsSync(shims));
    assert.ok(!existsSync(file(".zshenv")), "a file with only our block goes");
    assert.ok(!existsSync(file(".config/fish/conf.d/hungry-agents.fish")));
    assert.deepEqual([read(".zshrc"), read(".bashrc")], ["a\nb\n", "mine\n"]);
    assert.equal(read(".profile"), block("/another/install/shims"));
    assert.ok(lstatSync(file(".zprofile")).isSymbolicLink());
    assert.equal(read(".zprofile").trim(), "");
  });
}

for (const [name, run] of [
  ["install", (s: Sandbox) => runInstall(s.paths, { homeDir: s.tmp, linkSkill: false })],
  ["uninstall", (s: Sandbox) => runUninstall(s.paths, { homeDir: s.tmp })],
] as const) {
  test(`${name} removes the agy plugin of an older build, and only ours`, { skip: process.platform === "win32" }, () => {
    const s = sandbox();
    const plugin = join(s.paths.pluginsDir, "agy-plugin");
    const link = join(s.tmp, ".gemini", "config", "plugins", "hungry-agents");
    mkdirSync(plugin, { recursive: true });
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(plugin, link, "dir");
    run(s);
    assert.throws(() => lstatSync(link));
    assert.ok(!existsSync(plugin));

    mkdirSync(link);
    run(s);
    assert.ok(existsSync(link), "a plugin folder the user made stays");
  });
}

/** Everything under the home directory, except the stand-in CLIs. */
const filesIn = (s: Sandbox) =>
  (readdirSync(s.tmp, { recursive: true }) as string[]).filter((f) => !f.startsWith("bin")).sort();

/** Starts one session on each harness we support, so that each gets what a launch writes. */
function useEveryHarness(s: Sandbox) {
  s.fakeCli("security", `#!/bin/sh\necho "$@" >> "${join(s.tmp, "bin", "security-calls")}"\n`);
  for (const cli of ["claude", "grok", "agy", "opencode", "codex"]) {
    s.fakeCli(cli, "#!/bin/sh\nexit 0\n");
    s.account(`${cli}:a`, { collector: "manual", windows: [] });
  }
  s.save();
  saveSharedMcp(s.paths, { files: { command: "npx", args: ["files"] } });
  assert.equal(s.cli("install").status, 0);
  for (const cli of ["claude", "grok", "agy", "opencode", "codex"]) {
    const res = s.run("session", ["--cli", cli, "--", "hi"], { env: { HUNGRY_AGENTS_FORCE_ACCOUNT: `${cli}:a` } });
    assert.equal(res.status, 0, `${cli}: ${res.stderr}`);
  }
}

test("uninstall --purge leaves nothing behind", { skip: process.platform === "win32" }, () => {
  const s = sandbox();
  useEveryHarness(s);
  const before = filesIn(s);
  assert.match(s.cli("uninstall", "--purge", "--dry-run").stdout, /Would remove:/);
  assert.deepEqual(filesIn(s), before);
  const res = s.cli("uninstall", "--purge");
  assert.equal(res.status, 0, res.stderr);
  const left = filesIn(s).filter((f) => !lstatSync(join(s.tmp, f)).isDirectory());
  // agy's settings are shared by every install, so they run the default data directory's script, not this sandbox's.
  assert.deepEqual(left, [join(".local", "share", "hungry-agents", "run.mjs")]);
  if (process.platform === "darwin") {
    assert.match(
      readFileSync(join(s.tmp, "bin", "security-calls"), "utf8"),
      /delete-generic-password -s Claude Code-credentials-[0-9a-f]{8}/,
    );
  }
});

test("smoke sees each harness integration and uninstall keeps account data", () => {
  const s = sandbox();
  const config = join(s.tmp, ".gemini", "config");
  const mine = { serverUrl: "https://mine.invalid" };
  writeJson(join(config, "mcp_config.json"), { mcpServers: { mine } });
  writeJson(join(config, "hooks.json"), { "my-hooks": { enabled: true }, "hungry-agents-fuse": { enabled: true } });
  useEveryHarness(s);
  const json = (name: string) => JSON.parse(readFileSync(join(config, name), "utf8")) as Record<string, object>;
  assert.deepEqual(Object.keys(json("hooks.json")), ["my-hooks", "hungry-agents"]);
  assert.deepEqual(Object.keys(json("mcp_config.json")["mcpServers"]!).sort(), ["files", "hungry-agents", "mine"]);

  const profile = (cli: string, ...file: string[]) => join(s.paths.profilesDir, `${cli}__a`, ...file);
  const row = [
    ["claude:artifacts:hooks", join(s.paths.pluginsDir, "claude-plugin", "hooks", "hooks.json")],
    ["grok:profile:hooks", profile("grok", "grok", "hooks", "hungry-agents.json")],
    ["agy:profile:hooks_json", join(config, "hooks.json")],
    ["opencode:profile:plugin", profile("opencode", "plugins", "hungry-agents.js")],
    ["codex:profile:hooks", profile("codex", "codex", "hooks.json")],
  ] as const;
  const smoke = s.cli("smoke", "--backend", "hooks_only", "--json");
  assert.equal(smoke.status, 0, smoke.stderr || smoke.stdout);
  const { checks } = JSON.parse(smoke.stdout);
  for (const [id, file] of row) {
    assert.ok(checks.some((c: { id: string; severity: string; detail: string }) =>
      c.id === id && c.severity === "pass" && c.detail === file), id);
  }

  assert.equal(s.cli("uninstall").status, 0);
  for (const [id, file] of row) {
    assert.equal(existsSync(file), id.startsWith("agy:"), id);
  }
  assert.ok(!existsSync(profile("claude", "hungry-mcp.json")));
  assert.ok(!existsSync(profile("codex", "codex", "hungry-agents.config.toml")));
  assert.ok(!existsSync(profile("codex", "codex", "rules", "hungry-agents.rules")));
  assert.ok(existsSync(profile("opencode", "opencode.json")));
  assert.deepEqual(json("hooks.json"), { "my-hooks": { enabled: true } });
  assert.deepEqual(json("mcp_config.json"), { mcpServers: { mine } });
  const grokHome = join(s.paths.profilesDir, "grok__a", "grok");
  assert.ok(!existsSync(join(grokHome, "hooks", "hungry-agents.json")));
  assert.equal(readFileSync(join(grokHome, "config.toml"), "utf8"), "");
  assert.ok(existsSync(join(s.paths.profilesDir, "claude__a")));
  assert.ok(existsSync(s.paths.configFile));
});

for (const { cli, variable, artifact } of [
  { cli: "codex", variable: "CODEX_HOME", artifact: "hooks.json" },
  { cli: "claude", variable: "CLAUDE_CONFIG_DIR", artifact: "hungry-mcp.json" },
] as const) {
  test(`uninstall cleans ${cli} integration from a custom ${variable}`, () => {
    const s = sandbox();
    const home = join(s.tmp, "custom profile");
    const file = join(home, artifact);
    const mine = { hooks: { Stop: [{ hooks: [{ command: "my-hook" }] }] } };
    const env = { [variable]: home };
    s.account(`${cli}:a`, { collector: "manual", windows: [], env });
    s.save();
    s.fakeCli(cli, `#!${process.execPath}\nprocess.exit(0);\n`);
    saveSharedMcp(s.paths, { files: { command: "npx", args: ["files"] } });
    const auth = writeJson(join(home, "sign-in.json"), { user: "me" });
    if (cli === "codex") writeJson(file, mine);
    const started = s.run("session", ["--cli", cli, "--", "hi"], { env });
    assert.equal(started.status, 0, started.stderr);
    if (cli === "codex") {
      const current = JSON.parse(readFileSync(file, "utf8"));
      const other = { command: `"node" "${join(s.tmp, "other install", "run.mjs")}" hook --harness codex --event Stop` };
      current.hooks.Stop.at(-1).hooks.push(other);
      mine.hooks.Stop.push({ hooks: [other] });
      if (process.platform === "win32") writeJson(file, current);
      else {
        const target = writeJson(join(home, "dotfile.json"), current);
        rmSync(file);
        symlinkSync(target, file);
      }
    }
    const before = readFileSync(file, "utf8");
    assert.match(before, cli === "codex" ? /run\.mjs.*hook --harness codex/ : /"files"/);

    const dry = s.run("cli", ["uninstall", "--dry-run"], { env });
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(readFileSync(file, "utf8"), before);
    const removed = s.run("cli", ["uninstall"], { env });
    assert.equal(removed.status, 0, removed.stderr);
    assert.ok(!existsSync(join(s.paths.dataDir, "run.mjs")));
    if (cli === "codex") {
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), mine);
      if (process.platform !== "win32") assert.ok(lstatSync(file).isSymbolicLink());
    }
    else assert.ok(!existsSync(file), file);
    assert.ok(existsSync(auth));
  });
}
