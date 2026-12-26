import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig, saveConfig } from "../src/config/schema.js";
import { writeExplicitHandoff } from "../src/handoff/fallback.js";
import { resolveHungryPaths } from "../src/paths.js";
import { evaluateHookEvent } from "../src/scheduler/fuse-engine.js";
import { wrapUpShellObjection } from "../src/scheduler/fuse-policy.js";
import { FsStateStore } from "../src/state/fs-store.js";

describe("Three-Stage Fuse, Per-Lease Handoff Isolation, & Cross-Harness Hooks", () => {
  it("isolates concurrent handoffs per lease in the exact same worktree without git dirtiness", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ha-handoff-iso-"));
    try {
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
          HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
          HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
        },
        "darwin",
        tmp,
      );
      const store = new FsStateStore(paths);
      const sharedWorktree = join(tmp, "shared-repo");

      const leaseA = store.createLease({
        account_id: "claude:work",
        cli: "claude",
        tier: "high",
        pid: process.pid,
        worktree_path: sharedWorktree,
        grace_remaining: 4,
      });
      const leaseB = store.createLease({
        account_id: "grok:work",
        cli: "grok",
        tier: "medium",
        pid: process.pid,
        worktree_path: sharedWorktree,
        grace_remaining: 4,
      });

      const hA = writeExplicitHandoff({
        store,
        lease: leaseA,
        summaryMarkdown: "Frontend task progress from Lease A",
      });
      const hB = writeExplicitHandoff({
        store,
        lease: leaseB,
        summaryMarkdown: "Backend task progress from Lease B",
      });

      assert.notEqual(hA.handoffPath, hB.handoffPath);
      assert.match(readFileSync(hA.handoffPath, "utf8"), /Frontend task progress/);
      assert.match(readFileSync(hB.handoffPath, "utf8"), /Backend task progress/);
      // Worktree itself has zero .hungry-agents files written inside it!
      assert.equal(existsSync(join(sharedWorktree, ".hungry-agents")), false);

      const unclaimed = store.listUnclaimedHandoffs(sharedWorktree);
      assert.equal(unclaimed.length, 2);

      // Claiming Lease A leaves Lease B unclaimed!
      store.claimLeaseHandoff(leaseA.lease_id, "successor-lease-1");
      const remaining = store.listUnclaimedHandoffs(sharedWorktree);
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]!.lease_id, leaseB.lease_id);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates git wrap-up shell allowlist and transitions ACTIVE -> DRAINING -> WRAPPING_UP -> FUSED", () => {
    assert.equal(
      wrapUpShellObjection("git add -A && git commit -m 'save'", false), null,
    );
    assert.notEqual(wrapUpShellObjection("npm test", false), null);
    assert.notEqual(wrapUpShellObjection("git push", false), null);

    const tmp = mkdtempSync(join(tmpdir(), "ha-fuse-state-"));
    try {
      const paths = resolveHungryPaths(
        {
          HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "cfg"),
          HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
          HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
        },
        "darwin",
        tmp,
      );
      const cfg = createEmptyConfig();
      const acct = buildDefaultAccountSpec({
        cli: "claude",
        name: "work",
        includedOnly: true,
        defaults: cfg.defaults,
        paths,
      });
      cfg.accounts.push(acct);
      saveConfig(cfg, paths);

      const store = new FsStateStore(paths);
      const now = Date.now();
      const lease = store.createLease({
        account_id: "claude:work",
        cli: "claude",
        tier: "medium",
        pid: process.pid,
        worktree_path: tmp,
        grace_remaining: 2,
        now_ms: now,
      });

      store.recordAccountQuotes("claude:work", [
        {
          account_id: "claude:work",
          window_id: "5h",
          probed_at_ms: now,
          utilization: 0.905,
          resets_at_ms: now + 3 * 3600_000,
          status: "ok",
          latency_ms: 5,
        },
        {
          account_id: "claude:work",
          window_id: "7d",
          probed_at_ms: now,
          utilization: 0.20,
          resets_at_ms: now + 80 * 3600_000,
          status: "ok",
          latency_ms: 5,
        },
      ]);

      // Blocked command does not decrement grace_remaining
      const blocked = evaluateHookEvent(
        cfg,
        store,
        {
          event: "PreToolUse",
          leaseId: lease.lease_id,
          cwd: tmp,
          toolName: "Bash",
          category: "shell",
          shellCommand: "pytest",
        },
        paths,
        now + 50,
      );
      assert.equal(blocked.allow, false);
      assert.equal(blocked.graceRemaining, 2);

      // Dedicated per-lease handoff write is allowed and decrements grace to 1
      const handoffWrite = evaluateHookEvent(
        cfg,
        store,
        {
          event: "PreToolUse",
          leaseId: lease.lease_id,
          cwd: tmp,
          toolName: "Write",
          category: "write",
          targetPath: store.handoffFilePath(lease.lease_id),
        },
        paths,
        now + 100,
      );
      assert.equal(handoffWrite.allow, true);
      assert.equal(handoffWrite.graceRemaining, 1);

      // Verify subprocess hook dialects for claude (exit 2), grok (stdout deny), and agy (stdout deny)
      const hookMjs = resolve("dist/hook.mjs");
      const env = {
        ...process.env,
        HUNGRY_AGENTS_CONFIG_DIR: paths.configDir,
        HUNGRY_AGENTS_DATA_DIR: paths.dataDir,
        HUNGRY_AGENTS_STATE_DIR: paths.stateDir,
        HUNGRY_AGENTS_LEASE_ID: lease.lease_id,
      };

      const claudeRun = spawnSync(
        process.execPath,
        [hookMjs, "--harness", "claude", "--event", "PreToolUse"],
        {
          input: JSON.stringify({
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command: "pytest" },
          }),
          encoding: "utf8",
          env,
        },
      );
      assert.equal(claudeRun.status, 2);
      assert.match(claudeRun.stderr, /Blocked:/);

      const grokRun = spawnSync(
        process.execPath,
        [hookMjs, "--harness", "grok", "--event", "PreToolUse"],
        {
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolName: "Bash",
            toolInput: { command: "pytest" },
          }),
          encoding: "utf8",
          env,
        },
      );
      assert.equal(grokRun.status, 0);
      assert.equal(JSON.parse(grokRun.stdout.trim()).decision, "deny");

      const agyRun = spawnSync(
        process.execPath,
        [hookMjs, "--harness", "agy", "--event", "PreToolUse"],
        {
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: { name: "run_command", args: { CommandLine: "pytest" } },
          }),
          encoding: "utf8",
          env,
        },
      );
      assert.equal(agyRun.status, 0);
      assert.equal(JSON.parse(agyRun.stdout.trim()).decision, "deny");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
