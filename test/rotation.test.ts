import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { runDispatch } from "../src/cli/dispatch.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { waitForAccount } from "../src/scheduler/recovery.js";
import { droppedFlags, readSessionTask, rotatedArgs, withDroppedFlags } from "../src/session/rotation.js";
import type { RoutingResult } from "../src/types.js";
import { HOUR, sandbox } from "./helpers.js";

function workspace() {
  const s = sandbox();
  /** Sets every window of an account to the same reading. */
  const use = (accountId: string, used: number, resetsInHours: number, now?: number) => {
    s.quotaAll(accountId, used, resetsInHours, { now });
  };
  for (const id of ["agy:default", "claude:default"]) {
    s.account(id, { collector: "manual" });
    use(id, 0.1, 1);
  }
  s.save();
  return { ...s, use };
}

const SPEND_QUOTA = `const dir = process.env.HUNGRY_AGENTS_STATE_DIR + "/quotas/";
const file = dir + fs.readdirSync(dir).find((f) => f.startsWith("agy"));
const quota = JSON.parse(fs.readFileSync(file, "utf8"));
for (const w of Object.values(quota.windows)) w.utilization = 0.99;
fs.writeFileSync(file, JSON.stringify(quota));`;

const ASK_TO_MOVE = `execFileSync(process.execPath, [${JSON.stringify(resolve("dist/cli.mjs"))},
  "handoff", "--move", "--summary", "half done"]);`;

/** An agy that runs `beforeStop`, then ends its turn through the real Stop hook. */
const agyScript = (beforeStop: string, afterStop = "") => `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
${beforeStop}
execFileSync(process.execPath, [${JSON.stringify(resolve("dist/hook.mjs"))}, "--harness", "agy", "--event", "Stop"], { input: "{}" });
${afterStop}
`;

/**
 * Runs agy in a session. This agy runs `beforeStop`, ends its turn through
 * the real Stop hook and then sits there like an idle TUI; claude records its argv.
 */
function runAgy(
  t: ReturnType<typeof workspace>,
  prompt: string,
  env: NodeJS.ProcessEnv = {},
  beforeStop = SPEND_QUOTA,
) {
  const ran = (name: string) => JSON.stringify(join(t.tmp, `${name}-ran`));
  const idle = `fs.writeFileSync(${ran("agy")}, process.env.HUNGRY_AGENTS_LEASE_ID);\nsetInterval(() => {}, 1000);`;
  t.fakeCli("agy", agyScript(beforeStop, idle));
  t.fakeCli(
    "claude",
    `#!${process.execPath}
require("node:fs").writeFileSync(${ran("claude")},
  JSON.stringify({ lease: process.env.HUNGRY_AGENTS_LEASE_ID, argv: process.argv.slice(2) }));
`,
  );
  const res = t.run("session", ["--cli", "agy", "--", "-i", prompt], { env });
  assert.equal(res.status, 0, res.stderr);
  return {
    leaseId: readFileSync(join(t.tmp, "agy-ran"), "utf8"),
    next: JSON.parse(readFileSync(join(t.tmp, "claude-ran"), "utf8")) as { lease: string; argv: string[] },
  };
}

describe("a session that runs out of quota", () => {
  it("is stopped and carried on by another account, with no terminal backend", () => {
    const t = workspace();
    const { leaseId, next } = runAgy(t, "fix the bug");
    assert.equal(next.lease, leaseId);
    assert.match(next.argv.at(-1)!, /## Original task\n\nfix the bug[\s\S]*## Handoff/);
    const lease = t.store.getLease(leaseId)!;
    assert.deepEqual([lease.account_id, lease.state], ["claude:default", "EXITED"]);
  });

  it("is reported by dispatch with every account it ran on, and ends at --max-rollovers", () => {
    for (const [limit, expected] of [
      [[], [["agy:default", "agy", 75], ["claude:default", "claude", 9]]],
      [["--max-rollovers", "0"], [["agy:default", "agy", 75]]],
    ] as const) {
      const t = workspace();
      t.fakeCli("agy", agyScript(SPEND_QUOTA));
      t.fakeCli("claude", "#!/bin/sh\nexit 9\n");
      const res = t.cli("dispatch", "--cli", "agy", "--prompt", "fix the bug", "--json", ...limit);
      assert.equal(res.status, 1, res.stderr);
      const { ok, attempts } = JSON.parse(res.stdout) as Awaited<ReturnType<typeof runDispatch>>;
      assert.equal(ok, false);
      assert.deepEqual(attempts.map((a) => [a.account_id, a.cli, a.exit_code]), expected);
      assert.ok(attempts[0]!.handoff_file, "the fallback handoff is written");
    }
  });

  it("refuses a dispatch that cannot start", async () => {
    const t = workspace();
    for (const [opts, why] of [
      [{ importContextFile: "x.md" }, /requires an explicit harness/],
      [{ parentLeaseId: "nope" }, /Parent lease/],
    ] as const) {
      await assert.rejects(runDispatch(opts, t.paths), why);
    }
  });

  it("moves before that when the agent runs handoff --move", () => {
    const t = workspace();
    const { leaseId, next } = runAgy(t, "fix the bug", {}, ASK_TO_MOVE);
    assert.equal(next.lease, leaseId);
    assert.match(next.argv.at(-1)!, /handed off before its account reached the limit[\s\S]*half done/);
    assert.equal(t.store.getLease(leaseId)!.move_requested, undefined);
  });

  it("carries on a headless run that ended its turn on a draining account", () => {
    const t = workspace();
    const drain = `${SPEND_QUOTA.replace("0.99", "0.92")}
execFileSync(process.execPath, [${JSON.stringify(resolve("dist/cli.mjs"))}, "handoff", "--summary", "half done"]);`;
    t.fakeCli("agy", agyScript(drain));
    t.fakeCli("claude", "#!/bin/sh\nexit 9\n");
    const res = t.run("session", ["--cli", "agy", "--", "-p", "fix the bug"]);
    assert.equal(res.status, 9, res.stderr);
  });

  it("tells a parent, and keeps the id its reports and close_child use", () => {
    const t = workspace();
    const parent = t.lease("claude:default").lease_id;
    const { leaseId } = runAgy(t, "do the subtask", {
      HUNGRY_AGENTS_PARENT_LEASE_ID: parent,
      HUNGRY_AGENTS_ATTACH_CHILD: "1",
    });
    withAgentsStore(t.paths, (agents) => {
      assert.equal(agents.getSpawnByChild(leaseId)?.parent_lease_id, parent);
      assert.match(agents.listPendingForHook(parent).map((m) => m.body).join("\n"), /Moved to claude:default/);
    });
  });

  it("sleeps until quota is back, then carries on", async () => {
    const t = workspace();
    t.use("agy:default", 0.99, 2);
    t.use("claude:default", 0.99, 3);
    let now = Date.now();
    const reset = now + 2 * HOUR;
    const lines: string[] = [];
    const { candidate } = await waitForAccount({
      config: t.config,
      route: async () => t.pick({ nowMs: now, worktreePath: t.tmp }),
      pick: () => undefined,
      log: (line) => lines.push(line),
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        // The manual meters need a fresh reading once the window has reset.
        if (now > reset) t.use("agy:default", 0, 1, now);
      },
    });
    assert.equal(candidate?.account_id, "agy:default");
    assert.match(lines.join("\n"), /agy:default regains quota in 2h0\dm at /);
  });

  it("does not start a wait that only a refused sign-in could end", async () => {
    const t = workspace();
    const window = { window_id: "5h", eligible: false, probe_status: "auth_err" };
    const routing = { candidates: [{ account_id: "agy:default", eligible: false, windows: [window] }] };
    const { candidate } = await waitForAccount({
      config: t.config,
      route: async () => routing as unknown as RoutingResult,
      pick: () => undefined,
      log: () => {},
      sleep: async () => assert.fail("slept"),
    });
    assert.equal(candidate, null);
  });
});

describe("carrying a session's arguments to the next account", () => {
  it("keeps flags on the same harness and drops ones that reopen the old conversation", () => {
    const task = readSessionTask("claude", ["--resume", "abc", "--verbose", "-p", "do it"]);
    assert.equal(task.headless, true);
    assert.deepEqual(rotatedArgs(task, "claude", "next"), ["--verbose", "-p", "next"]);
  });

  it("finds the prompt, and whether the run is headless, in each harness's own syntax", () => {
    for (const [cli, args, headless, prompt] of [
      ["claude", ["hi", "--verbose"], false, "hi"],
      ["claude", ["--model", "opus", "x", "hi"], false, "hi"],
      ["claude", ["--model", "opus"], false, undefined],
      ["claude", ["--print"], true, undefined],
      ["claude", [], false, undefined],
      ["agy", ["-i", "hi"], false, "hi"],
      ["agy", ["hi"], false, undefined],
      ["opencode", ["run", "hi"], true, "hi"],
      ["opencode", ["run"], true, undefined],
      ["opencode", ["--prompt", "hi"], false, "hi"],
      ["opencode", ["project"], false, undefined],
    ] as const) {
      const task = readSessionTask(cli, [...args]);
      assert.deepEqual([task.headless, task.args[task.promptAt]], [headless, prompt], `${cli} ${args.join(" ")}`);
    }
    // A resume flag takes the next word only when that is not another flag.
    assert.deepEqual(readSessionTask("claude", ["--resume", "--verbose", "--session=a", "-c", "-r", "id"]).args, ["--verbose"]);
  });

  it("tells another harness which flags it is not enforcing", () => {
    const task = readSessionTask("claude", ["--model", "opus", "-p", "do it", "--disallowedTools", "Bash"]);
    assert.deepEqual(droppedFlags(task, "claude"), []);
    assert.deepEqual(droppedFlags(task, "grok"), ["--disallowedTools", "Bash"]);
    assert.match(withDroppedFlags("next", task, "grok"), /`--disallowedTools Bash`.*nothing enforces them/s);
    assert.equal(withDroppedFlags("next", readSessionTask("claude", ["do it"]), "grok"), "next");
  });

  it("builds fresh arguments for another harness", () => {
    const task = readSessionTask("opencode", ["run", "do it"]);
    assert.deepEqual(rotatedArgs(task, "agy", "next"), ["-p", "next"]);
  });
});
