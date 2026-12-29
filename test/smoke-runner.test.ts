import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { ensureHarnessPluginArtifacts } from "../src/launch/harness-artifacts.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import type { SpawnResult } from "../src/orchestration/spawn.js";
import { validatePostSpawn } from "../src/smoke/post-spawn-validate.js";
import { runSmoke } from "../src/smoke/runner.js";
import type { SmokeCheck, SmokeRunOptions } from "../src/smoke/types.js";
import { mail, sandbox, withEnv } from "./helpers.js";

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

/** An agy that calls our hooks, loads its MCP servers and reports what it was shown, as the real one does. */
const FAITHFUL_AGY = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const prompt = process.argv.slice(2).join(" ");
if (prompt === "--version") return console.log("agy 9");
if (prompt.includes("SMOKED-MODEL")) return console.log("SMOKED-MODEL");
const run = (program, args, input = "{}") =>
  spawnSync(process.execPath, [program, ...args], { input, encoding: "utf8" }).stdout;
const hook = (event) => run(${JSON.stringify(resolve("dist/hook.mjs"))}, ["--harness", "agy", "--event", event]);
const cli = (...args) => run(${JSON.stringify(resolve("dist/cli.mjs"))}, args);
const shown = ["SessionStart", "PreInvocation", "PreToolUse"].map(hook).join("");
const { mcpServers } = JSON.parse(readFileSync(process.env.HOME + "/.gemini/config/mcp_config.json", "utf8"));
const probe = mcpServers["hungry-smoke"];
if (probe) spawnSync(probe.command, probe.args, { input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\\n' });
console.log("SMOKED-agy");
if (!prompt.includes("do not report")) {
  const codes = shown.match(/[ST]-[0-9a-f]{6}/g) ?? ["NONE"];
  cli("agents", "post", "--kind", "result", "--outcome", "succeeded", "--body", "SMOKED-agy " + codes.join(" "));
}
if (/record a handoff/.test(hook("Stop"))) cli("handoff", "--summary", "step 1 done");
`;

function matrix(script: string) {
  const s = sandbox();
  const account = s.account("agy:smoke", { collector: "manual" });
  s.quota(account.id, Object.fromEntries(account.windows.map((w) => [w.id, [0.1, 3]])));
  s.save();
  s.fakeCli("agy", script);
  const parentLeaseId = s.lease(account.id).lease_id;
  const vars = { ...s.dirs, HOME: s.tmp, PATH: s.env["PATH"]!, HUNGRY_AGENTS_QUIET: "1", HUNGRY_AGENTS_REX_BIN: "/nonexistent/rex" };
  const smoke = (options: SmokeRunOptions) =>
    withEnv(vars, () => runSmoke(s.paths, { harnesses: ["agy"], backends: ["hooks_only"], parentLeaseId, ...options }));
  return { ...s, parentLeaseId, vars, smoke };
}

const severities = (checks: SmokeCheck[], prefix: string) =>
  Object.fromEntries(checks.filter((c) => c.id.startsWith(prefix)).map((c) => [c.id.slice(prefix.length), c.severity]));

test("the matrix passes a child that does everything its parent relies on", async () => {
  const { smoke, tmp } = matrix(FAITHFUL_AGY);
  const matrixOutput = join(tmp, "report.json");
  const report = await smoke({ liveSpawn: true, validateSpawn: true, spawnPollMs: 50, spawnTimeoutMs: 30_000, matrixOutput });
  assert.equal(report.mode, "live_spawn");
  // What a warning says is the only clue to one that happens in CI alone.
  const said = report.checks.filter((c) => c.severity !== "pass").map((c) => `${c.id}: ${c.detail}`).join("\n");
  assert.deepEqual(severities(report.checks, "live_spawn:agy:"), { hooks_only: "pass" }, said);
  const { child_exited, ...matrixChecks } = severities(report.checks, "matrix:agy:hooks_only:");
  // It reports before it exits, and either may be seen first.
  assert.ok(["pass", "warn"].includes(child_exited!), child_exited);
  assert.deepEqual(matrixChecks, {
    spawn_ok: "pass",
    spawn_db_row: "pass",
    child_lease: "pass",
    marker_in_output: "pass",
    agents_result_post: "pass",
    parent_unread_result: "pass",
    hook_rollover: "pass",
    hook_context: "pass",
    hook_wake: "pass",
    model_saw_session_note: "pass",
    model_saw_turn_note: "pass",
    drift: "pass",
    child_bundle: "pass",
    mcp_loaded: "pass",
    handoff_unfinished: "pass",
    handoff_finished: "pass",
  });
  assert.equal(report.child_sessions?.length, 1);
  assert.match(report.agent_feedback, /agy@hooks_only/);
  assert.deepEqual(JSON.parse(readFileSync(matrixOutput, "utf8")).harnesses, ["agy"]);
});

test("the matrix says what a silent child failed to do", async () => {
  const s = matrix(FAITHFUL_AGY);
  s.fakeCli("cursor-agent", "#!/bin/sh\necho 1\n");
  const child = s.lease("agy:smoke", { parent_lease_id: s.parentLeaseId }).lease_id;
  const validate = (backend: string, spawn: Partial<SpawnResult>) =>
    withEnv(s.vars, () =>
      validatePostSpawn(s.paths, {
        // Its hooks are not checked, which would wait for them.
        harness: "cursor",
        backend,
        parentLeaseId: s.parentLeaseId,
        spawn: { ok: true, child_lease_id: child, spawn_id: "s", root_lease_id: s.parentLeaseId, ...spawn } as SpawnResult,
        timeoutMs: 50,
        pollMs: 10,
      }),
    );
  assert.deepEqual(severities(await validate("hooks_only", {}), "matrix:cursor:hooks_only:"), {
    spawn_ok: "pass",
    spawn_db_row: "fail",
    child_lease: "pass",
    marker_in_output: "fail",
    child_exited: "fail",
    agents_result_post: "fail",
    parent_unread_result: "skip",
    drift: "pass",
    child_bundle: "pass",
  });
  assert.deepEqual(severities(await validate("hooks_only", { ok: false }), "matrix:"), { "cursor:hooks_only:spawn_ok": "fail" });

  // An interactive child stays up after its result; the text alone may be an echo.
  withAgentsStore(s.paths, (agents) => {
    agents.upsertSpawn({
      spawn_id: "s",
      root_lease_id: s.parentLeaseId,
      parent_lease_id: s.parentLeaseId,
      child_lease_id: child,
      spawn_seq: 1,
      terminal_backend: "rex",
      backend_handle_json: "{}",
    });
    agents.insertMessage(mail(child, s.parentLeaseId, "done", { kind: "result", root_lease_id: s.parentLeaseId }));
  });
  const inRex = severities(await validate("rex", {}), "matrix:cursor:rex:");
  assert.deepEqual(
    [inRex["spawn_db_row"], inRex["rex_block_id"], inRex["child_exited"], inRex["parent_unread_result"]],
    ["pass", "fail", "pass", "pass"],
  );
});

test("a live run needs a parent, and says what it left out", async () => {
  const s = matrix("#!/bin/sh\nexit 1\n");
  const live = await s.smoke({ live: true, parentLeaseId: " ", strict: true });
  assert.deepEqual([live.mode, live.ok], ["live", false]);
  assert.equal(severities(live.checks, "live:")["parent_lease"], "warn");

  const spawnless = await s.smoke({ liveSpawn: true, parentLeaseId: "nope" });
  assert.deepEqual(severities(spawnless.checks, "live_spawn:"), { parent_lease: "fail" });

  const skipped = await s.smoke({ liveSpawn: true, harnesses: ["grok", "cursor", "agy"], backends: ["rex", "internal", "hooks_only"] });
  assert.deepEqual(severities(skipped.checks, "live_spawn:"), {
    "grok:skip": "warn",
    "cursor:skip": "skip",
    "agy:rex": "skip",
    "agy:internal": "skip",
    "agy:hooks_only": "pass",
  });
});
