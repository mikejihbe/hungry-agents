import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";
import { runInstall, runUninstall } from "../src/cli/installer.js";
import { sandbox, withEnv } from "./helpers.js";

/**
 * Passes through when no account is set. As `claude:work` it edits a file and
 * uses tools until the fuse blows; as `claude:personal` it finishes the job.
 */
const FAKE_CLAUDE = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "login") process.exit(0);
const account = process.env.HUNGRY_AGENTS_ACCOUNT_ID;
if (!account) {
  process.stdout.write("PASSTHROUGH_OK\\n");
  process.exit(0);
}
if (account === "claude:personal") {
  writeFileSync("completed.txt", "ACCOUNT=" + account + "\\nHAS_HANDOFF=" + args.join(" ").includes("Automatic Quota Fuse Handoff"));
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

test("a fresh install onboards accounts purely via CLI commands and rolls over fused leases cleanly", () => {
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
  const zshenv = join(s.tmp, ".zshenv");
  writeFileSync(zshenv, 'export EDITOR="nvim"\n');
  runInstall(s.paths, { homeDir: s.tmp, platform: "darwin", modifyPath: true, installDaemon: false });
  s.fakeCli("claude", FAKE_CLAUDE);

  const inRepo = { cwd: repo, encoding: "utf8", env: { ...s.env, PATH: `${s.paths.shimsDir}${delimiter}${s.env.PATH}` } } as const;
  const cli = (...args: string[]) => {
    const res = spawnSync(process.execPath, [resolve("dist/cli.mjs"), ...args], inRepo);
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
    return res.stdout;
  };

  // With no accounts the shim just runs the real thing.
  assert.equal(spawnSync(join(s.paths.shimsDir, "claude"), ["-p", "hi"], inRepo).stdout.trim(), "PASSTHROUGH_OK");
  // `cursor` is the IDE launcher; only `cursor-agent` is ours to wrap.
  assert.ok(existsSync(join(s.paths.shimsDir, "cursor-agent")));
  assert.ok(!existsSync(join(s.paths.shimsDir, "cursor")));

  cli("login", "claude", "work", "--no-overage");
  cli("login", "claude", "personal");
  cli("login", "opencode", "studio", "--url", "http://127.0.0.1:11435", "--model", "omlx/Qwen3.5-122B-A10B-4bit");
  cli("config", "set", "warn-at", "84%");
  cli("account", "window", "claude:work", "5h", "--hard-limit", "90%");
  cli("account", "model", "claude:work", "--tier", "max", "--model", "claude-fable", "--effort", "high");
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
  assert.ok(result.attempts[0]!.handoff_file?.includes("/handoffs/"));
  assert.ok(!existsSync(join(repo, ".hungry-agents")), "handoffs stay out of the repo");
  assert.equal(readFileSync(join(repo, "completed.txt"), "utf8"), "ACCOUNT=claude:personal\nHAS_HANDOFF=true");

  cli("logout", "opencode:studio", "--purge");
  assert.ok(!existsSync(studio));
  runUninstall(s.paths, { homeDir: s.tmp });
  assert.equal(readFileSync(zshenv, "utf8"), 'export EDITOR="nvim"\n');
});

test("installs the service each system uses, and wrappers for both Windows shells", async () => {
  const s = sandbox();
  const calls = join(s.tmp, "calls");
  for (const name of ["systemctl", "launchctl"]) s.fakeCli(name, `#!/bin/sh\necho "${name} $*" >> "${calls}"\n`);
  const install = (platform: NodeJS.Platform) =>
    // Only our stand-ins are on PATH, so no real service manager can be reached.
    withEnv({ PATH: join(s.tmp, "bin") }, () =>
      runInstall(s.paths, { homeDir: s.tmp, platform, modifyPath: false, linkSkill: false, installDaemon: true }),
    );
  const linux = await install("linux");
  assert.match(readFileSync(join(linux.systemd_unit_dir!, "hungry-agents-poller.service"), "utf8"), /Restart=always/);
  const mac = await install("darwin");
  assert.match(readFileSync(mac.launchd_plist!, "utf8"), /<key>KeepAlive<\/key>\s*<true\/>/);
  if (process.platform !== "win32") {
    assert.match(readFileSync(calls, "utf8"), /systemctl --user enable --now[\s\S]*launchctl bootstrap/);
  }
  await install("win32");
  for (const file of ["claude.cmd", "claude.ps1", "hungry-agents.cmd"]) assert.ok(existsSync(join(s.paths.shimsDir, file)), file);
});

test("uninstall leaves a skill folder the user made", async () => {
  const s = sandbox();
  const skills = ["hungry-agents", "orchestration"].map((name) => join(s.tmp, ".agents", "skills", name));
  for (const dir of skills) mkdirSync(dir, { recursive: true });
  runInstall(s.paths, { homeDir: s.tmp, platform: "linux", modifyPath: false, installDaemon: false });
  await withEnv({ PATH: "" }, () => runUninstall(s.paths, { homeDir: s.tmp }));
  for (const dir of skills) assert.ok(existsSync(dir), dir);
});
