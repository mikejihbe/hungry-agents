import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runSmoke } from "../src/smoke/runner.js";
import { createEmptyConfig, saveConfig } from "../src/config/schema.js";
import { buildDefaultAccountSpec } from "../src/config/mutate.js";
import { resolveHungryPaths } from "../src/paths.js";
import { ensureHarnessPluginArtifacts } from "../src/shims/harness-artifacts.js";

function makePaths(tmp: string) {
  return resolveHungryPaths({
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
  });
}

test("runSmoke offline includes all harnesses and pass config when setup", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "ha-smoke-"));
  const paths = makePaths(tmp);
  mkdirSync(paths.configDir, { recursive: true });
  const cfg = createEmptyConfig();
  for (const cli of ["claude", "agy", "opencode"] as const) {
    cfg.accounts.push(
      buildDefaultAccountSpec({
        cli,
        name: "smoke",
        defaults: cfg.defaults,
        paths,
      }),
    );
  }
  saveConfig(cfg, paths);
  ensureHarnessPluginArtifacts(paths);

  const report = await runSmoke(paths, {
    harnesses: ["claude", "agy", "opencode", "grok", "cursor"],
    backends: ["hooks_only", "rex"],
    live: false,
  });

  assert.equal(report.mode, "offline");
  assert.equal(report.harnesses.length, 5);
  const ids = new Set(report.checks.map((c) => c.id));
  assert.ok(ids.has("global:config_readable"));
  assert.ok(ids.has("claude:account"));
  assert.ok(ids.has("agy:account"));
  assert.ok(report.checks.some((c) => c.id === "backend:hooks_only:available"));
  assert.ok(report.agent_feedback.includes("Hungry Agents smoke feedback"));
});