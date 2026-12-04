import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  generateStarterConfigToml,
  loadConfigFromTomlString,
} from "../src/config/schema.js";
import { StateStore } from "../src/db/store.js";
import { resolveHungryPaths } from "../src/paths.js";
import {
  evaluateHookEvent,
  isSafeWrapUpShellCommand,
} from "../src/scheduler/fuse.js";

describe("Three-Stage Drain / Git-Safe Wrap-Up Fuse (4C) & Cross-Harness Hooks", () => {
  it("validates safe git wrap-up shell commands and blocks test suites, pushes, pipes, and subshells", () => {
    assert.equal(
      isSafeWrapUpShellCommand("git status && git add -A && git commit -m 'wip: save state'", false).ok,
      true,
    );
    assert.equal(
      isSafeWrapUpShellCommand("git -C ./sub stash push -m 'quota rollover'", false).ok,
      true,
    );
    assert.equal(
      isSafeWrapUpShellCommand("pytest -q", false).ok,
      false,
    );
    assert.equal(
      isSafeWrapUpShellCommand("git add . && npm test", false).ok,
      false,
    );
    assert.equal(
      isSafeWrapUpShellCommand("git push origin main", false).ok,
      false,
    );
    assert.equal(
      isSafeWrapUpShellCommand("git commit -m 'skip' --no-verify", false).ok,
      false,
    );
    assert.equal(
      isSafeWrapUpShellCommand("git commit -m 'skip' --no-verify", true).ok,
      true,
    );
    assert.equal(
      isSafeWrapUpShellCommand("git status | cat", false).ok,
      false,
    );
    assert.equal(
      isSafeWrapUpShellCommand("git commit -m \"$(whoami)\"", false).ok,
      false,
    );
  });

  it("transitions ACTIVE -> DRAINING (85%) -> WRAPPING_UP (90%, 4 grace calls) -> FUSED (0 grace)", () => {
    const paths = resolveHungryPaths({}, "darwin", "/tmp/ha-fuse");
    const config = loadConfigFromTomlString(generateStarterConfigToml(), paths);
    const store = new StateStore(":memory:");
    const now = Date.now();

    const lease = store.createLease({
      account_id: "claude-work",
      cli: "claude",
      tier: "medium",
      pid: process.pid,
      worktree_path: "/tmp/wt",
      grace_remaining: 2, // test 2 grace calls
      now_ms: now,
    });

    // 1. At 86% -> DRAINING: edits & tests still allowed, warning injected
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "5h",
      probed_at_ms: now,
      utilization: 0.86,
      resets_at_ms: now + 3 * 3600 * 1000,
      status: "ok",
      latency_ms: 10,
    });
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "7d",
      probed_at_ms: now,
      utilization: 0.20,
      resets_at_ms: now + 80 * 3600 * 1000,
      status: "ok",
      latency_ms: 10,
    });

    const vDrain = evaluateHookEvent(
      config,
      store,
      {
        event: "PreToolUse",
        leaseId: lease.lease_id,
        cwd: "/tmp/wt",
        toolName: "Bash",
        category: "shell",
        shellCommand: "npm test",
      },
      now + 100,
    );
    assert.equal(vDrain.allow, true);
    assert.equal(vDrain.leaseState, "DRAINING");
    assert.match(vDrain.systemNotice ?? "", /drain watermark/);

    // 2. Cross 90% -> WRAPPING_UP: `npm test` and source `Edit` are BLOCKED, `git commit` & `handoff.md` ALLOWED
    store.recordSnapshot({
      account_id: "claude-work",
      window_id: "5h",
      probed_at_ms: now + 200,
      utilization: 0.905,
      resets_at_ms: now + 3 * 3600 * 1000,
      status: "ok",
      latency_ms: 10,
    });

    const vBlockedTest = evaluateHookEvent(
      config,
      store,
      {
        event: "PreToolUse",
        leaseId: lease.lease_id,
        cwd: "/tmp/wt",
        toolName: "Bash",
        category: "shell",
        shellCommand: "npm test",
      },
      now + 300,
    );
    assert.equal(vBlockedTest.allow, false);
    assert.equal(vBlockedTest.leaseState, "WRAPPING_UP");
    assert.equal(vBlockedTest.graceRemaining, 2); // blocked calls don't waste grace!

    // Grace call #1: git commit allowed -> graceRemaining becomes 1
    const vGitCommit = evaluateHookEvent(
      config,
      store,
      {
        event: "PreToolUse",
        leaseId: lease.lease_id,
        cwd: "/tmp/wt",
        toolName: "Bash",
        category: "shell",
        shellCommand: "git add -A && git commit -m 'checkpoint'",
      },
      now + 400,
    );
    assert.equal(vGitCommit.allow, true);
    assert.equal(vGitCommit.graceRemaining, 1);

    // Grace call #2: write .hungry-agents/handoff.md allowed -> graceRemaining becomes 0 (FUSED)
    const vHandoff = evaluateHookEvent(
      config,
      store,
      {
        event: "PreToolUse",
        leaseId: lease.lease_id,
        cwd: "/tmp/wt",
        toolName: "Write",
        category: "write",
        targetPath: "/tmp/wt/.hungry-agents/handoff.md",
      },
      now + 500,
    );
    assert.equal(vHandoff.allow, true);
    assert.equal(vHandoff.graceRemaining, 0);
    assert.equal(vHandoff.leaseState, "FUSED");

    // Any subsequent call is hard-blocked in FUSED state
    const vFused = evaluateHookEvent(
      config,
      store,
      {
        event: "PreToolUse",
        leaseId: lease.lease_id,
        cwd: "/tmp/wt",
        toolName: "Bash",
        category: "shell",
        shellCommand: "git status",
      },
      now + 600,
    );
    assert.equal(vFused.allow, false);
    assert.equal(vFused.leaseState, "FUSED");
    store.close();
  });

  it("emits exact wire protocols for claude (exit 2 + clean stderr), grok (stdout deny JSON), and agy (stdout deny JSON)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-hook-wire-"));
    try {
      const cfgDir = join(tmp, "cfg");
      const dataDir = join(tmp, "data");
      const stateDir = join(tmp, "state");
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: cfgDir,
          HUNGRY_AGENTS_DATA_DIR: dataDir,
          HUNGRY_AGENTS_STATE_DIR: stateDir,
        },
        "darwin",
        tmp,
      );
      writeFileSync(
        join(tmp, "config.toml"),
        generateStarterConfigToml(),
        "utf8",
      );
      const env = {
        ...process.env,
        HUNGRY_AGENTS_CONFIG_FILE: join(tmp, "config.toml"),
        HUNGRY_AGENTS_DATA_DIR: dataDir,
        HUNGRY_AGENTS_STATE_DIR: stateDir,
      };

      const store = new StateStore(paths.dbFile);
      const now = Date.now();
      store.recordSnapshot({
        account_id: "claude-work",
        window_id: "5h",
        probed_at_ms: now,
        utilization: 0.91,
        resets_at_ms: now + 3600_000,
        status: "ok",
        latency_ms: 5,
      });
      store.recordSnapshot({
        account_id: "claude-work",
        window_id: "7d",
        probed_at_ms: now,
        utilization: 0.30,
        resets_at_ms: now + 80 * 3600_000,
        status: "ok",
        latency_ms: 5,
      });
      const lease = store.createLease({
        account_id: "claude-work",
        cli: "claude",
        tier: "medium",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 4,
      });
      store.close();

      const hookMjs = resolve("dist/hook.mjs");

      // 1. Claude hook: exit 2, stderr has block reason and NO ExperimentalWarning noise
      const claudeRun = spawnSync(
        process.execPath,
        ["--no-warnings=ExperimentalWarning", hookMjs, "--harness", "claude", "--event", "PreToolUse"],
        {
          input: JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command: "pytest" },
          }),
          encoding: "utf8",
          env: { ...env, HUNGRY_AGENTS_LEASE_ID: lease.lease_id },
        },
      );
      assert.equal(claudeRun.status, 2);
      assert.doesNotMatch(claudeRun.stderr, /ExperimentalWarning/);
      assert.match(claudeRun.stderr, /Blocked:/);

      // 2. Grok hook: exit 0 + {"decision":"deny","reason":...} on stdout
      const grokRun = spawnSync(
        process.execPath,
        ["--no-warnings=ExperimentalWarning", hookMjs, "--harness", "grok", "--event", "PreToolUse"],
        {
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolName: "Bash",
            toolInput: { command: "cargo test" },
          }),
          encoding: "utf8",
          env: { ...env, HUNGRY_AGENTS_LEASE_ID: lease.lease_id },
        },
      );
      assert.equal(grokRun.status, 0);
      const grokJson = JSON.parse(grokRun.stdout.trim()) as {
        decision: string;
        reason: string;
      };
      assert.equal(grokJson.decision, "deny");
      assert.match(grokJson.reason, /Blocked:/);

      // 3. Antigravity (`agy`) hook: exit 0 + {"decision":"deny"} on blocked run_command, {"decision":"allow"} on git commit
      const agyDeny = spawnSync(
        process.execPath,
        ["--no-warnings=ExperimentalWarning", hookMjs, "--harness", "agy", "--event", "PreToolUse"],
        {
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
          }),
          encoding: "utf8",
          env: { ...env, HUNGRY_AGENTS_LEASE_ID: lease.lease_id },
        },
      );
      assert.equal(agyDeny.status, 0);
      assert.equal(JSON.parse(agyDeny.stdout.trim()).decision, "deny");

      const agyAllowGit = spawnSync(
        process.execPath,
        ["--no-warnings=ExperimentalWarning", hookMjs, "--harness", "agy", "--event", "PreToolUse"],
        {
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: {
              name: "run_command",
              args: { CommandLine: "git status && git commit -m 'save'" },
            },
          }),
          encoding: "utf8",
          env: { ...env, HUNGRY_AGENTS_LEASE_ID: lease.lease_id },
        },
      );
      assert.equal(agyAllowGit.status, 0);
      assert.equal(JSON.parse(agyAllowGit.stdout.trim()).decision, "allow");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
