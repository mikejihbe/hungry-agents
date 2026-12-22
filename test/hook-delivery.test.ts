import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { renderHookOutcome, renderNoLeaseOutcome } from "../src/hooks/adapters.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { resolveHungryPaths } from "../src/paths.js";
import { prepareSessionLaunchConfig } from "../src/shims/profile-setup.js";
import { FsStateStore } from "../src/state/fs-store.js";

test("agy gets no decision on allowed tools, so its permission prompts stay", () => {
  assert.equal(renderNoLeaseOutcome("agy", "PreToolUse").stdout, "");
  const io = renderHookOutcome(
    "agy",
    { event: "PreToolUse", leaseId: "x", cwd: "/", category: "shell" },
    { allow: true, leaseState: "ACTIVE", graceRemaining: 1, maxUtilization: 0 },
  );
  assert.equal(io.stdout, "");
});

test("claude notices are nested under hookSpecificOutput", () => {
  const io = renderHookOutcome(
    "claude",
    { event: "PostToolUse", leaseId: "x", cwd: "/", category: "shell" },
    {
      allow: true,
      leaseState: "DRAINING",
      graceRemaining: 1,
      maxUtilization: 0.88,
      systemNotice: "draining",
    },
  );
  assert.deepEqual(JSON.parse(io.stdout), {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: "draining",
    },
  });
});

test("agy is warned on PreInvocation once per quota state", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-delivery-"));
  const paths = resolveHungryPaths({
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  });
  const config = createEmptyConfig();
  const account = buildDefaultAccountSpec({
    cli: "agy",
    name: "default",
    defaults: config.defaults,
    paths,
  });
  config.accounts.push(account);
  const store = new FsStateStore(paths);
  const lease = store.createLease({
    parent_lease_id: null,
    account_id: account.id,
    cli: "agy",
    tier: "medium",
    model_id: null,
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 4,
  });
  for (const window_id of account.windows.map((w) => w.id)) {
    store.recordSnapshot({
      account_id: account.id,
      window_id,
      probed_at_ms: Date.now(),
      utilization: 0.88,
      resets_at_ms: Date.now() + 3_600_000,
      status: "ok",
      latency_ms: 1,
    });
  }
  const run = () =>
    runManagedHookPipeline({
      leaseId: lease.lease_id,
      input: { event: "PreInvocation", leaseId: lease.lease_id, cwd: tmp, category: "other" },
      harness: "agy",
      config,
      store,
      paths,
    });
  assert.match(run().systemNotice ?? "", /draining/);
  assert.equal(run().systemNotice, undefined);
});

test("a nested claude session uses its own account profile, not the parent's", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-nested-"));
  const paths = resolveHungryPaths({
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  });
  const config = createEmptyConfig();
  const account = buildDefaultAccountSpec({
    cli: "claude",
    name: "personal",
    defaults: config.defaults,
    paths,
  });
  const lease = new FsStateStore(paths).createLease({
    parent_lease_id: null,
    account_id: account.id,
    cli: "claude",
    tier: "medium",
    model_id: null,
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 1,
  });
  const { env } = prepareSessionLaunchConfig({
    account,
    modelSpec: account.models.medium!,
    lease,
    handoffFilePath: join(tmp, "handoff.md"),
    userArgv: [],
    paths,
    baseEnv: { CLAUDE_CONFIG_DIR: "/somewhere/claude__work" },
  });
  assert.equal(env.CLAUDE_CONFIG_DIR, account.profile_dir);
});

test("cursor launches carry no --allow flag, which cursor-agent rejects", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-cursor-argv-"));
  const paths = resolveHungryPaths({
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  });
  const config = createEmptyConfig();
  const account = buildDefaultAccountSpec({
    cli: "cursor",
    name: "personal",
    defaults: config.defaults,
    paths,
  });
  const lease = new FsStateStore(paths).createLease({
    parent_lease_id: null,
    account_id: account.id,
    cli: "cursor",
    tier: "medium",
    model_id: null,
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 1,
  });
  const { finalArgv } = prepareSessionLaunchConfig({
    account,
    modelSpec: account.models.medium!,
    lease,
    handoffFilePath: join(tmp, "handoff.md"),
    userArgv: [],
    paths,
  });
  assert.ok(!finalArgv.some((a) => a.startsWith("--allow")));
});
