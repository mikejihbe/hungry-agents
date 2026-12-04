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
import { StateStore } from "../src/db/store.js";
import { resolveHungryPaths } from "../src/paths.js";

describe("OSS Installer/Uninstaller & End-to-End Shim Rollover", () => {
  it("installs shims + shell RC fences cleanly and restores exact RC contents on uninstall while preserving profiles", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-install-"));
    try {
      const home = join(tmp, "home");
      mkdirSync(home, { recursive: true });
      const zshenv = join(home, ".zshenv");
      writeFileSync(zshenv, 'export EDITOR="vim"\n', "utf8");

      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(home, ".config", "hungry-agents"),
          HUNGRY_AGENTS_DATA_DIR: join(home, ".local", "share", "hungry-agents"),
          HUNGRY_AGENTS_STATE_DIR: join(home, ".local", "state", "hungry-agents"),
        },
        "darwin",
        home,
      );

      // Simulate an authenticated profile token that MUST survive uninstall
      mkdirSync(join(paths.profilesDir, "claude-work"), { recursive: true });
      writeFileSync(
        join(paths.profilesDir, "claude-work", ".credentials.json"),
        '{"accessToken":"keep-me"}',
        "utf8",
      );

      const manifest = runInstall(paths, {
        homeDir: home,
        platform: "darwin",
        configureOrca: false,
        installDaemon: false,
      });

      assert.equal(existsSync(join(paths.shimsDir, "claude")), true);
      assert.equal(existsSync(join(paths.shimsDir, "grok")), true);
      assert.equal(existsSync(join(paths.shimsDir, "agy")), true);
      assert.equal(existsSync(join(paths.shimsDir, "opencode")), true);
      assert.match(readFileSync(zshenv, "utf8"), /hungry-agents initialize/);
      assert.equal(manifest.shimmed_clis.length, 4);

      const uninstallRes = runUninstall(paths, {
        homeDir: home,
        platform: "darwin",
        purgeState: false,
        purgeProfiles: false,
      });

      assert.equal(existsSync(paths.shimsDir), false);
      assert.equal(readFileSync(zshenv, "utf8"), 'export EDITOR="vim"\n');
      assert.equal(
        existsSync(join(paths.profilesDir, "claude-work", ".credentials.json")),
        true,
      );
      assert.ok(uninstallRes.preserved.includes(paths.profilesDir));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes --version through unblocked at 99% quota, and rolls a fused session (exit 75) onto the next account with auto-generated handoff.md", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-e2e-rollover-"));
    try {
      const home = join(tmp, "home");
      const fakeBinDir = join(tmp, "fake-upstream-bin");
      const repoDir = join(tmp, "worktree");
      mkdirSync(home, { recursive: true });
      mkdirSync(fakeBinDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      // Initialize a real git repo in repoDir so fallback handoff captures git status/diff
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
        modifyPath: false,
        configureOrca: false,
        installDaemon: false,
      });

      const hookMjs = resolve("dist/hook.mjs");
      const cliMjs = resolve("dist/cli.mjs");

      // Create a fake upstream `claude` executable in fakeBinDir:
      // - `--version` prints "fake-claude 1.0.0"
      // - On `claude-work`: modifies `app.ts` and runs 2 PostToolUse hooks that push optimistic burn >= 90%, triggering FUSED!
      // - On `claude-personal`: verifies the rolled-over prompt contains `.hungry-agents/handoff.md` and writes `completed.txt`!
      const fakeClaudePath = join(fakeBinDir, "claude");
      writeFileSync(
        fakeClaudePath,
        `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("fake-claude 1.0.0\\n");
  process.exit(0);
}

const account = process.env.HUNGRY_AGENTS_ACCOUNT_ID;
if (account === "claude-work") {
  writeFileSync("app.ts", "export const x = 2; // partial work\\n", "utf8");
  // Simulate tool step pushing utilization over 90% and hitting PreToolUse fuse
  for (let i = 0; i < 6; i++) {
    spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", ${JSON.stringify(hookMjs)}, "--harness", "claude", "--event", "PostToolUse"], {
      input: JSON.stringify({ hook_event_name: "PostToolUse", tool_name: "Edit" }),
      env: process.env,
    });
  }
  // Consume/trigger PreToolUse until FUSED
  for (let i = 0; i < 5; i++) {
    spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", ${JSON.stringify(hookMjs)}, "--harness", "claude", "--event", "PreToolUse"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" } }),
      env: process.env,
    });
  }
  process.exit(1);
}

if (account === "claude-personal") {
  const fullPrompt = args.join(" ");
  writeFileSync("completed.txt", "ACCOUNT=" + account + "\\nHAS_HANDOFF=" + fullPrompt.includes("Automatic Quota Fuse Handoff"), "utf8");
  process.exit(0);
}
process.exit(2);
`,
        "utf8",
      );
      chmodSync(fakeClaudePath, 0o755);

      const env = {
        ...process.env,
        HUNGRY_AGENTS_CONFIG_DIR: paths.configDir,
        HUNGRY_AGENTS_DATA_DIR: paths.dataDir,
        HUNGRY_AGENTS_STATE_DIR: paths.stateDir,
        PATH: `${paths.shimsDir}${delimiter}${fakeBinDir}${delimiter}${process.env.PATH ?? ""}`,
      };

      // 1. Even before any quota probes exist (when claude-work fails closed!), `claude --version` passes straight through!
      const verRun = spawnSync(join(paths.shimsDir, "claude"), ["--version"], {
        cwd: repoDir,
        encoding: "utf8",
        env,
      });
      assert.equal(verRun.status, 0);
      assert.equal(verRun.stdout.trim(), "fake-claude 1.0.0");

      // 2. Seed quotas: claude-work at 89.6% (0.4% expiring in 15m -> 0.016/h -> wins EDF first, then +0.45% tool burn crosses 90%!),
      //    claude-personal at 86.0% (6% headroom to 92% expiring in 4.5h -> 0.0133/h -> second choice)
      const store = new StateStore(paths.dbFile);
      const now = Date.now();
      store.recordSnapshot({
        account_id: "claude-work",
        window_id: "5h",
        probed_at_ms: now,
        utilization: 0.896,
        resets_at_ms: now + 0.25 * 3600_000,
        status: "ok",
        latency_ms: 5,
      });
      store.recordSnapshot({
        account_id: "claude-work",
        window_id: "7d",
        probed_at_ms: now,
        utilization: 0.20,
        resets_at_ms: now + 20 * 3600_000,
        status: "ok",
        latency_ms: 5,
      });
      store.recordSnapshot({
        account_id: "claude-personal",
        window_id: "5h",
        probed_at_ms: now,
        utilization: 0.86,
        resets_at_ms: now + 4.5 * 3600_000,
        status: "ok",
        latency_ms: 5,
      });
      store.recordSnapshot({
        account_id: "claude-personal",
        window_id: "7d",
        probed_at_ms: now,
        utilization: 0.50,
        resets_at_ms: now + 80 * 3600_000,
        status: "ok",
        latency_ms: 5,
      });
      store.close();

      // 3. Run `hungry-agents dispatch` -> starts on claude-work, fuses at 90%, writes 0-token handoff.md, rolls over to claude-personal, and succeeds!
      const disp = spawnSync(
        process.execPath,
        [
          "--no-warnings=ExperimentalWarning",
          cliMjs,
          "dispatch",
          "--cli",
          "claude",
          "--tier",
          "medium",
          "--prompt",
          "Finish updating app.ts",
          "--json",
        ],
        {
          cwd: repoDir,
          encoding: "utf8",
          env,
        },
      );

      assert.equal(disp.status, 0, `dispatch stderr: ${disp.stderr}`);
      const dispJson = JSON.parse(disp.stdout.trim()) as {
        ok: boolean;
        attempts: Array<{ account_id: string; exit_code: number }>;
      };
      assert.equal(dispJson.ok, true);
      assert.equal(dispJson.attempts.length, 2);
      assert.equal(dispJson.attempts[0]!.account_id, "claude-work");
      assert.equal(dispJson.attempts[0]!.exit_code, 75);
      assert.equal(dispJson.attempts[1]!.account_id, "claude-personal");
      assert.equal(dispJson.attempts[1]!.exit_code, 0);

      assert.equal(
        existsSync(join(repoDir, ".hungry-agents", "handoff.md")),
        true,
      );
      const completed = readFileSync(join(repoDir, "completed.txt"), "utf8");
      assert.match(completed, /ACCOUNT=claude-personal/);
      assert.match(completed, /HAS_HANDOFF=true/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
