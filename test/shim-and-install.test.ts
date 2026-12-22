import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { runInstall, runUninstall } from "../src/cli/installer.js";
import { resolveHungryPaths } from "../src/paths.js";

describe("Zero-TOML CLI Onboarding, Installer/Uninstaller, & Per-Lease Rollover", () => {
  it("starts with 0 accounts, onboards accounts purely via CLI commands, customizes windows/models, and rolls over fused leases cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-cli-e2e-"));
    try {
      const home = join(tmp, "home");
      const fakeBinDir = join(tmp, "fake-upstream-bin");
      const repoDir = join(tmp, "worktree");
      mkdirSync(home, { recursive: true });
      mkdirSync(fakeBinDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      const zshenv = join(home, ".zshenv");
      writeFileSync(zshenv, 'export EDITOR="nvim"\n', "utf8");

      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "ignore",
      });
      execFileSync("git", ["config", "user.name", "Test"], {
        cwd: repoDir,
        stdio: "ignore",
      });
      writeFileSync(join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
      execFileSync("git", ["add", "app.ts"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "initial"], {
        cwd: repoDir,
        stdio: "ignore",
      });

      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(home, ".config", "hungry-agents"),
          HUNGRY_AGENTS_DATA_DIR: join(home, ".local", "share", "hungry-agents"),
          HUNGRY_AGENTS_STATE_DIR: join(home, ".local", "state", "hungry-agents"),
        },
        "darwin",
        home,
      );

      runInstall(paths, {
        homeDir: home,
        platform: "darwin",
        modifyPath: true,
        installDaemon: false,
      });

      const cliMjs = resolve("dist/cli.mjs");
      const hookMjs = resolve("dist/hook.mjs");

      const fakeClaudePath = join(fakeBinDir, "claude");
      writeFileSync(
        fakeClaudePath,
        `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");

const args = process.argv.slice(2);
if (args[0] === "login") {
  process.exit(0);
}
if (args.includes("--version")) {
  process.stdout.write("fake-claude 2.0.0\\n");
  process.exit(0);
}

const account = process.env.HUNGRY_AGENTS_ACCOUNT_ID;
if (!account) {
  // Unconfigured passthrough when 0 accounts exist
  process.stdout.write("PASSTHROUGH_OK\\n");
  process.exit(0);
}

if (account === "claude:work") {
  writeFileSync("app.ts", "export const x = 2; // partial edit\\n", "utf8");
  for (let i = 0; i < 6; i++) {
    spawnSync(process.execPath, [${JSON.stringify(hookMjs)}, "--harness", "claude", "--event", "PostToolUse"], {
      input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit" }),
      env: process.env,
    });
  }
  for (let i = 0; i < 5; i++) {
    spawnSync(process.execPath, [${JSON.stringify(hookMjs)}, "--harness", "claude", "--event", "PreToolUse"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" } }),
      env: process.env,
    });
  }
  process.exit(1);
}

if (account === "claude:personal") {
  const fullPrompt = args.join(" ");
  writeFileSync("completed.txt", "ACCOUNT=" + account + "\\nHAS_HANDOFF=" + fullPrompt.includes("Automatic Quota Fuse Handoff"), "utf8");
  process.exit(0);
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(fakeClaudePath, 0o755);

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HUNGRY_AGENTS_CONFIG_DIR: paths.configDir,
        HUNGRY_AGENTS_DATA_DIR: paths.dataDir,
        HUNGRY_AGENTS_STATE_DIR: paths.stateDir,
        PATH: `${paths.shimsDir}${delimiter}${fakeBinDir}${delimiter}${process.env.PATH ?? ""}`,
      };
      delete env.HUNGRY_AGENTS_SHIM_DEPTH;
      delete env.HUNGRY_AGENTS_LEASE_ID;
      delete env.HUNGRY_AGENTS_ACCOUNT_ID;
      delete env.HUNGRY_AGENTS_FORCE_ACCOUNT;
      delete env.HUNGRY_AGENTS_TIER;
      delete env.HUNGRY_AGENTS_PARENT_LEASE_ID;
      delete env.HUNGRY_AGENTS_ROOT_LEASE_ID;

      const runCli = (...cliArgs: string[]) =>
        spawnSync(process.execPath, [cliMjs, ...cliArgs], {
          cwd: repoDir,
          encoding: "utf8",
          env,
        });

      // 1. With 0 accounts registered, invoking the `claude` shim passes straight through cleanly!
      const passRun = spawnSync(join(paths.shimsDir, "claude"), ["-p", "hi"], {
        cwd: repoDir,
        encoding: "utf8",
        env,
      });
      assert.equal(passRun.status, 0);
      assert.equal(passRun.stdout.trim(), "PASSTHROUGH_OK");

      // The cursor shim wraps the `cursor-agent` CLI and must NOT shadow `cursor` (the IDE launcher)
      assert.equal(existsSync(join(paths.shimsDir, "cursor-agent")), true);
      assert.equal(existsSync(join(paths.shimsDir, "cursor")), false);

      // 2. Register accounts & customize policy purely via CLI (zero hand-edited config.toml!)
      assert.equal(runCli("login", "claude", "work", "--no-overage").status, 0);
      assert.equal(runCli("login", "claude", "personal").status, 0);
      assert.equal(
        runCli(
          "login",
          "opencode",
          "studio",
          "--url",
          "http://127.0.0.1:11435",
          "--model",
          "omlx/Qwen3.5-122B-A10B-4bit",
        ).status,
        0,
      );
      assert.equal(runCli("config", "set", "warn-at", "84%").status, 0);
      assert.equal(
        runCli("account", "window", "claude:work", "5h", "--hard-limit", "90%").status,
        0,
      );
      assert.equal(
        runCli(
          "account",
          "model",
          "claude:work",
          "--tier",
          "max",
          "--model",
          "claude-fable",
          "--effort",
          "high",
        ).status,
        0,
      );

      // Verify OpenCode profile auto-generated opencode.json!
      assert.equal(
        existsSync(join(paths.profilesDir, "opencode__studio", "opencode.json")),
        true,
      );

      // 3. Seed quotas via CLI `set-quota` (`claude:work` expiring in 15m -> wins EDF first, then fuses at 90% -> rolls to `claude:personal`)
      assert.equal(
        runCli("set-quota", "claude:work", "5h", "89.6%", "--resets-in", "15m").status,
        0,
      );
      assert.equal(
        runCli("set-quota", "claude:work", "7d", "20%", "--resets-in", "20h").status,
        0,
      );
      assert.equal(
        runCli("set-quota", "claude:personal", "5h", "86%", "--resets-in", "4.5h").status,
        0,
      );
      assert.equal(
        runCli("set-quota", "claude:personal", "7d", "40%", "--resets-in", "80h").status,
        0,
      );

      const disp = runCli(
        "dispatch",
        "--cli",
        "claude",
        "--tier",
        "medium",
        "--prompt",
        "Finish updating app.ts",
        "--json",
      );
      assert.equal(disp.status, 0, `dispatch stderr: ${disp.stderr}`);
      const dispJson = JSON.parse(disp.stdout.trim()) as {
        ok: boolean;
        attempts: Array<{
          account_id: string;
          lease_id: string | null;
          exit_code: number;
          handoff_file?: string | null;
        }>;
      };
      assert.equal(dispJson.ok, true);
      assert.equal(dispJson.attempts.length, 2);
      assert.equal(dispJson.attempts[0]!.account_id, "claude:work");
      assert.equal(dispJson.attempts[0]!.exit_code, 75);
      assert.ok(dispJson.attempts[0]!.handoff_file?.includes("/handoffs/"));
      assert.equal(dispJson.attempts[1]!.account_id, "claude:personal");
      assert.equal(dispJson.attempts[1]!.exit_code, 0);

      // Verify git repo stayed clean of `.hungry-agents` handoff files
      assert.equal(existsSync(join(repoDir, ".hungry-agents")), false);
      const completed = readFileSync(join(repoDir, "completed.txt"), "utf8");
      assert.match(completed, /ACCOUNT=claude:personal/);
      assert.match(completed, /HAS_HANDOFF=true/);

      // 4. Test `logout` and clean `uninstall`
      assert.equal(runCli("logout", "opencode:studio", "--purge").status, 0);
      assert.equal(
        existsSync(join(paths.profilesDir, "opencode__studio")),
        false,
      );

      runUninstall(paths, {
        homeDir: home,
        platform: "darwin",
      });
      assert.equal(readFileSync(zshenv, "utf8"), 'export EDITOR="nvim"\n');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
