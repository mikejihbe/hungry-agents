import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { runDispatch } from "../src/cli/dispatch.js";
import { configRefresher } from "../src/config/schema.js";
import { withAgentsStore } from "../src/orchestration/db.js";
import { waitForAccount } from "../src/scheduler/recovery.js";
import { droppedFlags, readSessionTask, rotatedArgs, withDroppedFlags } from "../src/session/launch-request.js";
import { rotationPrompt } from "../src/session/rotation.js";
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

  it("is carried on although config.toml stopped reading while it ran", () => {
    const t = workspace();
    const breakConfig = `fs.appendFileSync(${JSON.stringify(t.paths.configFile)}, "\\n[defaults\\n");`;
    t.fakeCli("agy", agyScript(SPEND_QUOTA, breakConfig));
    t.fakeCli("claude", "#!/bin/sh\nexit 9\n");
    const res = t.run("session", ["--cli", "agy", "--", "-p", "fix the bug"]);
    assert.equal(res.status, 9, res.stderr);
    assert.match(res.stderr, /Keeping the config read earlier/);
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

/** Waits on a fake clock for `minutes`, unless an account takes the work first. */
async function waitFor(
  t: ReturnType<typeof workspace>,
  minutes: number,
  read: (now: number, minute: number) => void,
  heldUntil?: (start: number) => Map<string, number>,
) {
  const start = Date.now();
  let now = start;
  const logged: string[] = [];
  const told: string[] = [];
  const over = new Error("time is up");
  const found = await waitForAccount({
    config: t.config,
    route: async () => {
      read(now, Math.round((now - start) / 60_000));
      return t.pick({ nowMs: now, worktreePath: t.tmp });
    },
    pick: () => undefined,
    ...(heldUntil ? { heldUntil: heldUntil(start) } : {}),
    log: (line) => logged.push(line),
    onWait: (message) => told.push(message),
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      if (now > start + minutes * 60_000) throw over;
    },
  }).catch((err: unknown) => {
    if (err !== over) throw err;
    return null;
  });
  /** Wait messages, without the list of accounts that opens a wait. */
  const said = logged.filter((line) => !line.startsWith("no account can take this"));
  return { said, told, taken: found?.candidate?.account_id };
}

/** Every window of an account spent, with these resets and probe results. */
function spend(
  t: ReturnType<typeof workspace>,
  accountId: string,
  resetsAtMs: number | null,
  now: number,
  status: "ok" | "auth_err" = "ok",
) {
  const hours = resetsAtMs === null ? null : (resetsAtMs - now) / HOUR;
  const ids = t.config.accounts.find((a) => a.id === accountId)!.windows.map((w) => w.id);
  const windows = Object.fromEntries(ids.map((id) => [id, [0.99, hours] as [number, number | null]]));
  t.quota(accountId, windows, { now, status, ...(status === "ok" ? {} : { error: "401" }) });
}

describe("what a wait says", () => {
  it("names a sign-in refused after it started, once each time, to the log and the parent", async () => {
    const t = workspace();
    const reset = Date.now() + 2 * HOUR;
    const { said, told } = await waitFor(t, 60, (now, minute) => {
      const refused = (minute >= 10 && minute < 25) || minute >= 40;
      spend(t, "agy:default", reset, now, refused ? "auth_err" : "ok");
      spend(t, "claude:default", reset + HOUR, now);
    });
    const refusals = told.filter((line) => /^agy:default: auth error: 401 — run "hungry-agents login agy:default"$/.test(line));
    assert.equal(refusals.length, 2);
    assert.equal(said.filter((line) => line === refusals[0]).length, 2);
    assert.equal(told.length, 3);
  });

  it("gives the time quota returns rather than a look at a signed-out account", async () => {
    const t = workspace();
    const reset = Date.now() + 3 * HOUR;
    const { said } = await waitFor(t, 30, (now) => {
      spend(t, "claude:default", reset, now);
      spend(t, "agy:default", reset, now, "auth_err");
    });
    assert.equal(said.length, 1);
    assert.match(said[0]!, /claude:default regains quota in 3h0\dm /);
  });

  it("names the next look for a held account, and takes it when the hold ends", async () => {
    const t = workspace();
    const { said, taken } = await waitFor(
      t,
      30,
      (now) => {
        t.use("agy:default", 0.1, 1, now);
        spend(t, "claude:default", null, now, "auth_err");
      },
      (start) => new Map([["agy:default", start + 15 * 60_000]]),
    );
    assert.match(said[0]!, /checking again in 10m at .* to see whether agy:default is usable/);
    assert.equal(taken, "agy:default");
  });

  it("is not repeated for a reset time that is unknown or moves by less than a minute", async () => {
    for (const resetsAt of [() => null, (start: number, minute: number) => start + 2 * HOUR + ((minute * 7) % 900)]) {
      const t = workspace();
      const start = Date.now();
      const { said, told } = await waitFor(t, 30, (now, minute) => {
        for (const id of ["agy:default", "claude:default"]) spend(t, id, resetsAt(start, minute), now);
      });
      assert.equal(said.length, 1, said.join("\n"));
      assert.equal(told.length, 1);
    }
  });
});

describe("the config during a wait", () => {
  it("stays as last read while the file is broken or missing, and is followed once it reads again", () => {
    const t = workspace();
    const good = readFileSync(t.paths.configFile, "utf8");
    const logged: string[] = [];
    const refresh = configRefresher(t.config, t.paths, (line) => logged.push(line));
    for (const breakIt of [() => writeFileSync(t.paths.configFile, `${good}\n[defaults\n`), () => rmSync(t.paths.configFile)]) {
      breakIt();
      assert.equal(refresh().accounts.length, 2);
      assert.equal(refresh().accounts.length, 2);
      writeFileSync(t.paths.configFile, good.replace("claude:default", "claude:renamed"));
      assert.deepEqual(refresh().accounts.map((a) => a.id), ["agy:default", "claude:renamed"]);
      writeFileSync(t.paths.configFile, good);
      refresh();
    }
    assert.equal(logged.length, 2);
    assert.match(logged[0]!, /^Keeping the config read earlier: Invalid TOML/);
    assert.match(logged[1]!, /is missing$/);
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

  it("carries the original Claude task past a valueless flag and a trailing -p", () => {
    const flag = "--exclude-dynamic-system-prompt-sections";
    for (const args of [[flag, "do it", "-p"], ["-p", flag, "do it"]]) {
      const task = readSessionTask("claude", args);
      assert.match(rotationPrompt(task, null, null, false), /## Original task\n\ndo it/);
      assert.deepEqual(rotatedArgs(task, "claude", "next"), args.map((arg) => arg === "do it" ? "next" : arg));
    }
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
