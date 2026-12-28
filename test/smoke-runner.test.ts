import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureHarnessPluginArtifacts } from "../src/launch/harness-artifacts.js";
import { runSmoke } from "../src/smoke/runner.js";
import { sandbox, withEnv } from "./helpers.js";

test("runSmoke offline includes all harnesses and pass config when setup", async () => {
  const s = sandbox();
  for (const cli of ["claude", "agy", "opencode", "codex"]) s.account(`${cli}:smoke`);
  s.save();
  ensureHarnessPluginArtifacts(s.paths);
  // The developer's own Rex must not be started.
  const report = await withEnv({ HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex" }, () =>
    runSmoke(s.paths, {
      harnesses: ["claude", "agy", "opencode", "grok", "cursor", "codex"],
      backends: ["hooks_only", "rex"],
      live: false,
    }),
  );
  assert.equal(report.mode, "offline");
  assert.equal(report.harnesses.length, 6);
  const ids = report.checks.map((c) => c.id);
  for (const id of ["global:config_readable", "claude:account", "agy:account", "codex:account", "backend:hooks_only:available"]) {
    assert.ok(ids.includes(id), id);
  }
  assert.match(report.agent_feedback, /Hungry Agents smoke feedback/);
});
