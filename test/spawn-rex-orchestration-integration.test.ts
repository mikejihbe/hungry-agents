/**
 * CI integration chain for Rex spawn + parent/child IPC + agy hook rendering.
 * Does not drive a live agy TUI or sandbox (those need a manual / smoke checklist).
 *
 * Full agent iteration loop (parent agy → Rex child → agents post → overseer drain)
 * is covered here at the subprocess/DB/hook layer; add optional `npm run test:smoke-agy`
 * later if you wire a leased agy session in CI.
 */
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderHookOutcome } from "../src/hooks/adapters.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { agentsDbPath, openAgentsStore } from "../src/orchestration/db.js";
import { drainAgentsForHook } from "../src/orchestration/hook-drain.js";
import {
  parseRexCreationJson,
  resolveRexBinary,
  rexServerReachable,
} from "../src/orchestration/terminal-backends/rex-cli.js";
import { resolveHungryPaths } from "../src/paths.js";
import { createEmptyConfig, saveConfig } from "../src/config/schema.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { FsStateStore } from "../src/state/fs-store.js";
import { buildShimLaunchEnv } from "../src/session/routed-launcher.js";
import { resolveDistBundlePaths } from "../src/shims/harness-artifacts.js";
import { LeaseRecord } from "../src/types.js";

const fakeRex = join(process.cwd(), "test", "fixtures", "fake-rex.mjs");

function envWithFakeRex(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HUNGRY_AGENTS_REX_BIN: fakeRex,
    ...extra,
  };
}

function makePaths(tmp: string) {
  return resolveHungryPaths({
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  });
}

test("integration: rex JSON + spawn lease env (spawnChildInRex covered in rex-backend.test)", () => {
  const stdout = JSON.stringify({
    window_id: "window:w1",
    block_ids: ["block:b1"],
    revision: 1,
  });
  const creation = parseRexCreationJson(stdout);
  assert.equal(creation?.block_id, "block:b1");

  const env = buildShimLaunchEnv({
    bundles: resolveDistBundlePaths(),
    cli: "agy",
    accountId: "agy:default",
    tier: "medium",
    cliArgs: ["-p", "hi"],
    parentLeaseId: "parent-lease",
    shimDepth: 0,
  });
  assert.equal(env.HUNGRY_AGENTS_SHIM_DEPTH, "0");

  chmodSync(fakeRex, 0o755);
  const tmp = mkdtempSync(join(tmpdir(), "ha-int-rex-"));
  const paths = makePaths(tmp);
  const rexEnv = envWithFakeRex();
  assert.equal(
    resolveRexBinary(paths, rexEnv),
    fakeRex,
    "HUNGRY_AGENTS_REX_BIN must resolve for Rex spawns",
  );
  assert.equal(rexServerReachable(paths, rexEnv), true);
});

test("integration: child result reaches agy through PreInvocation injectSteps", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-int-drain-"));
  const paths = makePaths(tmp);
  const store = new FsStateStore(paths);
  const cfg = createEmptyConfig();
  const acct = buildDefaultAccountSpec({
    cli: "agy",
    name: "default",
    defaults: cfg.defaults,
    paths,
  });
  cfg.accounts.push(acct);
  saveConfig(cfg, paths);

  const parentId = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
  const childId = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";
  const now = Date.now();
  const parentLease: LeaseRecord = {
    lease_id: parentId,
    parent_lease_id: null,
    account_id: acct.id,
    billed_message_ids: [],
    cli: "agy",
    tier: "medium",
    model_id: null,
    pid: process.pid,
    host: "local",
    worktree_path: tmp,
    state: "ACTIVE",
    grace_remaining: 3,
    started_at_ms: now,
    heartbeat_at_ms: now,
    ended_at_ms: null,
    exit_code: null,
    estimated_cached_tokens: 0,
    handoff_path: null,
    handoff_claimed_by: null,
    turns: [],
  };
  const childLease: LeaseRecord = {
    ...parentLease,
    lease_id: childId,
    parent_lease_id: parentId,
  };
  mkdirSync(paths.leasesDir, { recursive: true });
  for (const l of [parentLease, childLease]) {
    writeFileSync(
      join(paths.leasesDir, `${l.lease_id}.json`),
      JSON.stringify(l) + "\n",
    );
  }

  const agents = openAgentsStore(paths);
  try {
    agents.insertMessage({
      root_lease_id: parentId,
      from_lease_id: childId,
      to_lease_id: parentId,
      kind: "result",
      deliver: "hook",
      body: "Poem done: tiny shoes beside the door.",
    });
  } finally {
    agents.close();
  }

  process.env.HUNGRY_AGENTS_AGENTS_DB = agentsDbPath(paths);
  process.env.HUNGRY_AGENTS_ROOT_LEASE_ID = parentId;
  process.env.HUNGRY_AGENTS_CONFIG_DIR = paths.configDir;
  process.env.HUNGRY_AGENTS_STATE_DIR = paths.stateDir;
  process.env.HUNGRY_AGENTS_DATA_DIR = paths.dataDir;

  const drain = drainAgentsForHook({
    leaseId: parentId,
    event: "PreToolUse",
    store,
    paths,
  });
  assert.ok(drain?.includes("Poem done"));

  const io = renderHookOutcome(
    "agy",
    { event: "PreInvocation", leaseId: parentId, cwd: tmp, category: "other" },
    {
      allow: true,
      leaseState: "ACTIVE",
      graceRemaining: 3,
      maxUtilization: 0.5,
      systemNotice: drain,
    },
  );
  assert.ok(io.stdout.includes("injectSteps"));
  assert.ok(io.stdout.includes("[hungry-agents overseer]"));
});

test("integration: SessionStart includes lease preamble for agy", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-int-preamble-"));
  const paths = makePaths(tmp);
  const cfg = createEmptyConfig();
  const acct = buildDefaultAccountSpec({
    cli: "agy",
    name: "default",
    defaults: cfg.defaults,
    paths,
  });
  cfg.accounts.push(acct);
  saveConfig(cfg, paths);
  const store = new FsStateStore(paths);
  const leaseId = "cccccccc-cccc-4ccc-cccc-cccccccccccc";
  const now = Date.now();
  store.createLease({
    lease_id: leaseId,
    account_id: acct.id,
    cli: "agy",
    tier: "medium",
    pid: process.pid,
    worktree_path: tmp,
    grace_remaining: 3,
  });

  process.env.HUNGRY_AGENTS_CONFIG_DIR = paths.configDir;
  process.env.HUNGRY_AGENTS_STATE_DIR = paths.stateDir;
  process.env.HUNGRY_AGENTS_DATA_DIR = paths.dataDir;

  const verdict = runManagedHookPipeline({
    leaseId,
    input: {
      event: "SessionStart",
      leaseId,
      cwd: tmp,
      category: "other",
    },
    paths,
    config: cfg,
    store,
  });
  assert.ok(verdict.systemNotice?.includes("Quota-managed session active"));
  assert.ok(verdict.systemNotice?.includes(leaseId));

  const agyIo = renderHookOutcome("agy", {
    event: "SessionStart",
    leaseId,
    cwd: tmp,
    category: "other",
  }, verdict);
  const agyPayload = JSON.parse(agyIo.stdout) as {
    injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
  };
  assert.ok(
    agyPayload.injectSteps?.[0]?.systemMessage?.systemMessage?.includes(
      "Quota-managed",
    ),
  );
});

test("integration: resolveRexBinary uses PATH (regression for env.PATH string bug)", () => {
  chmodSync(fakeRex, 0o755);
  const tmp = mkdtempSync(join(tmpdir(), "ha-int-bin-"));
  const paths = makePaths(tmp);
  const binDir = join(tmp, "bin");
  mkdirSync(binDir, { recursive: true });
  const rexCopy = join(binDir, "rex");
  copyFileSync(fakeRex, rexCopy);
  chmodSync(rexCopy, 0o755);
  assert.equal(resolveRexBinary(paths, { PATH: binDir }), rexCopy);
});