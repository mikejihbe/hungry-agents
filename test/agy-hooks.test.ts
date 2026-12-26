import { PREAPPROVED_TOOLS } from "../src/mcp/preapproved.js";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { createEmptyConfig } from "../src/config/schema.js";
import { resolveHungryPaths } from "../src/paths.js";
import {
  HUNGRY_AGY_HOOK_SET_ID,
  buildAgySessionSettings,
  ensureAgyProfileIntegration,
  resolveAgyHooksJsonPath,
  resolveAgyMcpConfigPath,
} from "../src/shims/agy-hooks.js";
import { prepareSessionLaunchConfig } from "../src/shims/profile-setup.js";
import { LeaseRecord } from "../src/types.js";

test("ensureAgyProfileHooks merges into gemini config hooks.json and mcp_config.json", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-agy-hooks-"));
  const configDir = join(tmp, ".gemini", "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "hooks.json"),
    JSON.stringify({ "other-tool": { enabled: true } }),
    "utf8",
  );
  // agy ignores GEMINI_CONFIG_DIR, so we must too.
  const env = { HOME: tmp, GEMINI_CONFIG_DIR: join(tmp, "elsewhere") };
  assert.equal(resolveAgyHooksJsonPath(env), join(configDir, "hooks.json"));

  const { hooksFile, mcpFile } = ensureAgyProfileIntegration(env);
  const parsed = JSON.parse(readFileSync(hooksFile, "utf8")) as Record<
    string,
    { PreToolUse?: unknown[]; PreInvocation?: unknown[]; enabled?: boolean }
  >;
  assert.equal(parsed[HUNGRY_AGY_HOOK_SET_ID]?.enabled, true);
  assert.ok(parsed[HUNGRY_AGY_HOOK_SET_ID]?.PreToolUse);
  assert.equal(resolveAgyMcpConfigPath(env), mcpFile);
  const mcp = JSON.parse(readFileSync(mcpFile, "utf8")) as {
    mcpServers?: Record<string, { command?: string }>;
  };
  assert.ok(mcp.mcpServers?.["hungry-agents"]?.command);
  assert.ok(parsed["other-tool"]);
  assert.ok(parsed[HUNGRY_AGY_HOOK_SET_ID]?.PreInvocation);
});

test("prepareSessionLaunchConfig avoids top-level --model on interactive opencode and injects after opencode run", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-opencode-argv-"));
  const paths = resolveHungryPaths({
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  });
  const cfg = createEmptyConfig();
  const acct = buildDefaultAccountSpec({
    cli: "opencode",
    name: "local",
    defaults: cfg.defaults,
    paths,
  });
  const now = Date.now();
  const lease: LeaseRecord = {
    lease_id: "11111111-1111-4111-8111-111111111111",
    parent_lease_id: null,
    account_id: acct.id,
    billed_message_ids: [],
    cli: "opencode",
    tier: "medium",
    model_id: "omlx/Qwen4-35B",
    pid: process.pid,
    host: "localhost",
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

  const interactiveCfg = prepareSessionLaunchConfig({
    account: acct,
    modelSpec: { model: "omlx/Qwen4-35B", role: "primary", optimistic_turn_cost: 0 },
    lease,
    handoffFilePath: join(tmp, "handoff.md"),
    userArgv: ["--prompt", "hello"],
    paths,
  });
  assert.deepEqual(interactiveCfg.finalArgv, ["--auto", "--standalone", "--prompt", "hello"]);

  const runCfg = prepareSessionLaunchConfig({
    account: acct,
    modelSpec: { model: "omlx/Qwen4-35B", role: "primary", optimistic_turn_cost: 0 },
    lease,
    handoffFilePath: join(tmp, "handoff.md"),
    userArgv: ["run", "hello"],
    paths,
  });
  assert.deepEqual(runCfg.finalArgv, [
    "run", "--auto", "--standalone", "--model", "omlx/Qwen4-35B", "hello",
  ]);
});

test("agy session settings add our rules and keep the user's", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-agy-settings-"));
  const dir = join(tmp, ".gemini", "antigravity-cli");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "settings.json");
  const original = JSON.stringify({
    permissions: { allow: ["command(git)"], deny: ["command(sudo)"] },
  });
  writeFileSync(file, original, "utf8");

  assert.deepEqual(JSON.parse(buildAgySessionSettings({ HOME: tmp })), {
    permissions: {
      allow: ["command(git)", ...PREAPPROVED_TOOLS.map((t) => `mcp(hungry-agents/${t})`), "command(hungry-agents)"],
      deny: ["command(sudo)"],
    },
  });
  assert.equal(readFileSync(file, "utf8"), original);
});
