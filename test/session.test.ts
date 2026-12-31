/** What the launcher does around the real CLI, played here by a script that records how it was run. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { writeExplicitHandoff } from "../src/handoff/fallback.js";
import { sandbox, writeJson } from "./helpers.js";

interface Ran {
  argv: string[];
  lease?: string;
  account?: string;
}

/** `rest` runs after the recording, with `fs` and `store(change)`, which edits the session's lease. */
function setup(rest = "", accounts = ["claude:work", "claude:personal"]) {
  const s = sandbox();
  for (const id of accounts) {
    s.account(id, { collector: "manual" });
    // Work resets first, so it is the one picked.
    s.quota(id, { "5h": [0.1, id === "claude:work" ? 1 : 4], "7d": [0.1, 80] });
  }
  s.save();
  const record = join(s.tmp, "ran.jsonl");
  s.fakeCli(
    "claude",
    `#!${process.execPath}
const fs = require("node:fs");
const { HUNGRY_AGENTS_LEASE_ID: lease, HUNGRY_AGENTS_ACCOUNT_ID: account, HUNGRY_AGENTS_STATE_DIR: state } = process.env;
const store = (change) => {
  const file = state + "/leases/" + lease + ".json";
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  // The session notes our pid just after starting us, and this write takes no lock, so it has to come second.
  for (let i = 0; i < 500 && !read().harness; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  fs.writeFileSync(file, JSON.stringify({ ...read(), ...change }));
};
${rest}
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), lease, account }) + "\\n");
`,
  );
  return {
    ...s,
    startedAt: Date.now(),
    session: (args: string[], env: NodeJS.ProcessEnv = {}) => s.run("session", ["--cli", "claude", "--", ...args], { env }),
    ran: (): Ran[] =>
      existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Ran) : [],
  };
}

test("a session runs under a lease, which ends with it", () => {
  const s = setup();
  s.session(["-p", "hi"]);
  const { lease, account } = s.ran().at(-1)!;
  assert.equal(account, "claude:work");
  assert.equal(s.store.getLease(lease!)?.state, "EXITED");
});

test("the launcher's account and tier are used", () => {
  const s = setup();
  s.session(["-p", "hi"], { HUNGRY_AGENTS_FORCE_ACCOUNT: "claude:personal", HUNGRY_AGENTS_TIER: "high" });
  const [{ account, lease }] = s.ran() as [Ran];
  assert.deepEqual([account, s.store.getLease(lease!)?.tier], ["claude:personal", "high"]);
});

test("a resumed session takes over the handoff, and a child leaves its parent's alone", () => {
  const s = setup();
  const parent = s.lease("claude:work");
  writeExplicitHandoff({ store: s.store, lease: parent, summaryMarkdown: "half done" });
  const waiting = () => s.store.listUnclaimedHandoffs(s.tmp).length;
  s.session(["-p", "hi"], { HUNGRY_AGENTS_PARENT_LEASE_ID: parent.lease_id });
  assert.equal(waiting(), 1);
  s.store.updateLease(parent.lease_id, (l) => (l.state = "EXITED"));
  s.session(["-p", "hi"], { HUNGRY_AGENTS_RESUME_LEASE: parent.lease_id });
  assert.equal(waiting(), 0);
});

test("a headless run that is out of quota still finishes its last turn", { timeout: 30_000 }, () => {
  // Longer than the pause after which an idle session would be stopped.
  const s = setup(`if (account === "claude:work") {
  store({ state: "ROLLING_OVER", turn_ended_at_ms: Date.now() });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_500);
}`);
  s.session(["-p", "hi"]);
  assert.deepEqual(s.ran().map((r) => r.account), ["claude:work", "claude:personal"]);
});

test("a spent CLI that ignores being told to stop is killed, and the session moves", { timeout: 30_000 }, () => {
  const s = setup(`if (account === "claude:work") {
  process.on("SIGTERM", () => {});
  store({ state: "ROLLING_OVER", turn_ended_at_ms: Date.now() - 60_000 });
  setTimeout(() => process.exit(0), 15_000);
}`);
  s.session(["hi"]);
  const ran = s.ran();
  assert.deepEqual(ran.map((r) => r.account), ["claude:work", "claude:personal"]);
  const { started_at_ms: moved } = s.store.getLease(ran[0]!.lease!)!;
  const killedAfter = moved - s.startedAt;
  assert.ok(killedAfter < 12_000, `took ${killedAfter} ms`);
});

test("a finished task ends the session on a spent account, and is not run again", { timeout: 30_000 }, () => {
  const s = setup(`require("node:child_process").execFileSync(process.execPath, [${JSON.stringify(resolve("dist/cli.mjs"))}, "handoff", "--done"]);
store({ state: "ROLLING_OVER", turn_ended_at_ms: Date.now() });
if (!process.argv.includes("-p")) setTimeout(() => {}, 10_000);`);
  for (const args of [["-p", "hi"], ["hi"]]) {
    const res = s.session(args);
    assert.equal(res.status, 0, res.stderr);
    const lease = s.store.getLease(s.ran().at(-1)!.lease!)!;
    assert.deepEqual([lease.state, lease.account_id, lease.handoff_path], ["EXITED", "claude:work", null]);
  }
  assert.equal(s.ran().length, 2);
});

for (const [how, onTerm] of Object.entries({ "obeys it": "process.exit(0);", "ignores it": "" })) {
  test(`a signal ends the session, even one due to move, when the CLI ${how}`, { skip: process.platform === "win32" }, async () => {
    const s = setup(`store({ state: "ROLLING_OVER" });
process.on("SIGTERM", () => { fs.writeFileSync("signalled", ""); ${onTerm} });
setInterval(() => {}, 1000);`);
    const session = spawn(process.execPath, [resolve("dist/session.mjs"), "--cli", "claude", "--", "hi"], {
      cwd: s.tmp,
      env: s.env,
      stdio: "ignore",
    });
    const exited = once(session, "exit");
    try {
      for (let i = 0; i < 200 && s.ran().length === 0; i++) await delay(50);
      session.kill("SIGTERM");
      await Promise.race([exited, delay(8_000)]);
      assert.ok(existsSync(join(s.tmp, "signalled")));
      assert.notEqual(session.exitCode, null);
      assert.deepEqual(s.ran().map((r) => r.account), ["claude:work"]);
    } finally {
      session.kill("SIGKILL");
    }
  });
}

/** Has nobody able to read the session's lease from then on. */
const holdLease = `const hold = () => fs.chmodSync(state + "/leases/" + lease + ".json", 0);`;

for (const [what, rest, exit, accounts] of [
  ["a harness's exit code is passed on", "hold(); setTimeout(() => process.exit(3), 3_500);", 3, 1],
  [
    "a session stopped to move says that it could not",
    `store({ state: "ROLLING_OVER", turn_ended_at_ms: Date.now() - 60_000 });
process.on("SIGTERM", () => { hold(); process.exit(0); });
setTimeout(() => {}, 15_000);`,
    75,
    1,
  ],
  [
    "a session stopped to move does so once it can",
    `if (account === "claude:work") {
  store({ state: "ROLLING_OVER", turn_ended_at_ms: Date.now() - 60_000 });
  process.on("SIGTERM", () => {
    hold();
    require("node:child_process").spawn("sh", ["-c", "sleep 1.5; chmod 644 " + state + "/leases/" + lease + ".json"], { detached: true, stdio: "ignore" }).unref();
    process.exit(0);
  });
  setTimeout(() => {}, 15_000);
}`,
    0,
    2,
  ],
] as const) {
  test(`while its lease cannot be read, ${what}`, { skip: process.platform === "win32", timeout: 40_000 }, () => {
    const s = setup(`${holdLease}\n${rest}`);
    const { status, stderr } = s.session(["hi"]);
    assert.equal(status, exit, stderr);
    assert.equal(s.ran().length, accounts);
    assert.equal(stderr.match(/EACCES.*open/g)?.length, 1, stderr);
  });
}

function accessSetup(rest = "") {
  const s = setup(`
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
if (args.includes("--safe-mode")) {
  const { CLAUDE_CONFIG_DIR: profile, FAKE_ACCESS: override } = process.env;
  fs.appendFileSync("checks", JSON.stringify({ profile, model }) + "\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  const status = override ?? (profile.endsWith("claude__personal") ? "credits" : "budget");
  if (status === "credits") {
    console.log(JSON.stringify({
      type: "result", is_error: true, api_error_status: 429,
      api_error_code: "credits_required", api_error: "model_requires_usage_credits",
    }));
  } else if (status === "budget") {
    console.log(JSON.stringify({ type: "result", is_error: true, subtype: "error_max_budget_usd", total_cost_usd: 0.0274 }));
  } else if (status === "ok") {
    console.log(JSON.stringify({ type: "result", is_error: false, result: "OK" }));
  } else {
    console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, api_error_type: "rate_limit_error" }));
  }
  process.exit(status === "ok" ? 0 : 1);
}
${rest}
`);
  const personal = "claude:personal";
  const max = { HUNGRY_AGENTS_TIER: "max", HUNGRY_AGENTS_FORCE_ACCOUNT: personal };
  const model = (r: Ran) => r.argv[r.argv.indexOf("--model") + 1];
  const checks = (): { profile: string; model: string }[] => {
    const file = join(s.tmp, "checks");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((row) => JSON.parse(row)) : [];
  };
  return { ...s, max, personal, checks, models: () => s.ran().map(model) };
}

test("a Fable credit refusal downgrades the launch, and an allowed Fable stays selected on another account", () => {
  const s = accessSetup();
  const res = s.session(["-p", "hi"], s.max);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /"claude:personal" needs usage credits for fable\. Using opus/);
  const lease = s.store.getLease(s.ran()[0]!.lease!)!;
  assert.deepEqual([lease.tier, lease.model_tier, lease.model_id], ["max", "high", "opus"]);

  assert.equal(s.session(["hi"], s.max).status, 0);
  const work = { ...s.max, HUNGRY_AGENTS_FORCE_ACCOUNT: "claude:work" };
  for (let i = 0; i < 2; i++) assert.equal(s.session(["hi"], work).status, 0);
  assert.deepEqual(s.models(), ["opus", "opus", "fable", "fable"]);
  assert.deepEqual(s.checks(), s.config.accounts.slice().reverse().map((a) => ({ profile: a.profile_dir, model: "fable" })));

  // Force the next launch to reread access after credits have been enabled.
  const dir = join(s.paths.stateDir, "model-access");
  const entries = readdirSync(dir).map((file) => join(dir, file));
  assert.deepEqual(entries.map((file) => JSON.parse(readFileSync(file, "utf8")).status).sort(), ["allowed", "credits_required"]);
  for (const file of entries) writeJson(file, { status: "credits_required", expiresAt: 0 });
  assert.equal(s.session(["hi"], { ...s.max, FAKE_ACCESS: "ok" }).status, 0);
  assert.equal(s.models().at(-1), "fable");
  assert.equal(s.checks().length, 3);
});

test("a move checks the destination and a resume can restore the requested model", () => {
  const s = accessSetup(`
if (account === "claude:work" && process.env.FAKE_MOVE) {
  store({ state: "ROLLING_OVER", turn_ended_at_ms: Date.now() });
}
`);
  const work = { ...s.max, HUNGRY_AGENTS_FORCE_ACCOUNT: "claude:work" };
  const res = s.session(["-p", "hi"], { ...work, FAKE_MOVE: "1" });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(s.ran().map((r) => r.account), ["claude:work", s.personal]);
  assert.deepEqual(s.models(), ["fable", "opus"]);
  const id = s.ran()[0]!.lease!;
  assert.equal(s.store.getLease(id)?.model_tier, "high");

  const resumed = s.session(["--resume", "old-provider-session"], { ...work, HUNGRY_AGENTS_RESUME_LEASE: id });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(s.models(), ["fable", "opus", "fable"]);
  assert.equal(s.store.getLease(id)?.model_tier, undefined);
  assert.equal(s.checks().length, 2);
});

for (const hasLowerTier of [true, false]) {
  test(`dispatch tries another account for Fable when the first refuses it (lower tier: ${hasLowerTier})`, () => {
    const s = accessSetup();
    s.quotaAll("claude:work", 0.1, 4);
    s.quotaAll(s.personal, 0.1, 1);
    const account = s.config.accounts.find((a) => a.id === s.personal)!;
    if (!hasLowerTier) account.models = { max: account.models.max! };
    s.save();

    assert.equal(s.pick({ tier: "max" }).chosen?.account_id, s.personal);
    const dispatch = s.cli("dispatch", "--cli", "claude", "--tier", "max", "--prompt", "hi");
    assert.equal(dispatch.status, 0, dispatch.stderr);
    assert.deepEqual([s.ran().map((r) => r.account), s.models()], [["claude:work"], ["fable"]]);

    const explanation = s.cli("explain", "--cli", "claude", "--tier", "max", "--json");
    assert.equal(explanation.status, 0, explanation.stderr);
    const { chosen, candidates } = JSON.parse(explanation.stdout);
    assert.deepEqual([chosen.account_id, chosen.model_spec.model], ["claude:work", "fable"]);
    const refused = candidates.find((c: { account_id: string }) => c.account_id === s.personal);
    if (hasLowerTier) {
      assert.deepEqual([refused.tier, refused.model_tier, refused.model_spec.model], ["max", "high", "opus"]);
    } else {
      assert.match(refused.disqualify_reason, /needs usage credits for fable/);
    }
  });
}

test("dispatch and a child without a terminal backend use the same access check", () => {
  const s = accessSetup();
  const parent = s.lease(s.personal);
  s.config.accounts.find((a) => a.id === "claude:work")!.enabled = false;
  s.save();
  const args = ["--cli", "claude", "--tier", "max", "--prompt", "hi"];
  const dispatch = s.cli("dispatch", ...args);
  assert.equal(dispatch.status, 0, dispatch.stderr);
  const child = s.cli("spawn", ...args, "--parent-lease", parent.lease_id, "--terminal-backend", "hooks_only");
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(s.models(), ["opus", "opus"]);
  for (const { lease } of s.ran()) assert.equal(s.store.getLease(lease!)?.model_tier, "high");
  assert.equal(s.checks().length, 1);
});

test("routing uses the fallback model's quota windows and respects an explicit model", () => {
  const s = accessSetup();
  const account = s.config.accounts.find((a) => a.id === s.personal)!;
  s.config.accounts.find((a) => a.id === "claude:work")!.enabled = false;
  account.models.max!.windows = ["5h"];
  account.models.high!.windows = ["7d"];
  s.save();
  s.quota(s.personal, { "5h": [0.1, 1], "7d": [1, 80] });

  const explanation = s.cli("explain", "--cli", "claude", "--tier", "max", "--json");
  assert.equal(explanation.status, 1, explanation.stderr);
  const { chosen, candidates } = JSON.parse(explanation.stdout);
  assert.equal(chosen, null);
  assert.deepEqual(candidates[0].windows.map((w: { window_id: string }) => w.window_id), ["7d"]);
  assert.equal(candidates[0].model_tier, "high");

  const explicit = s.cli("open", "--cli", "claude", "--tier", "max", "--", "--model", "fable");
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.deepEqual(s.models(), ["fable"]);
  assert.equal(s.checks().length, 1);
});

test("explicit models skip the probe and unrelated 429s keep Fable", () => {
  const s = accessSetup();
  for (const flags of [["--model", "fable"], ["--model=fable"]]) {
    assert.equal(s.session(["-p", "hi", ...flags], s.max).status, 0);
    assert.deepEqual(s.ran().at(-1)?.argv.slice(-flags.length), flags);
  }
  const account = s.config.accounts.find((a) => a.id === s.personal)!;
  account.extra_args = ["--model", "opus"];
  s.save();
  assert.equal(s.session(["hi"], s.max).status, 0);
  assert.equal(s.models().at(-1), "opus");
  assert.deepEqual(s.checks(), []);
  account.extra_args = [];
  s.save();
  for (let i = 0; i < 2; i++) {
    assert.equal(s.session(["hi"], { ...s.max, FAKE_ACCESS: "unrelated" }).status, 0);
    assert.equal(s.models().at(-1), "fable");
  }
  assert.equal(s.checks().length, 1);
});

test("a credit refusal skips lower tiers without a different usable model", () => {
  const s = accessSetup();
  const account = s.config.accounts.find((a) => a.id === s.personal)!;
  account.models.high!.model = "claude-fable-5-2";
  delete account.models.medium;
  s.save();
  assert.equal(s.session(["hi"], s.max).status, 0);
  assert.deepEqual(s.models(), ["haiku"]);
  assert.deepEqual(s.checks().map((c) => c.model), ["fable", "claude-fable-5-2"]);

  delete account.models.low;
  s.save();
  const failed = s.session(["hi"], s.max);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /has no usable lower tier/);
  assert.deepEqual(s.models(), ["haiku"]);
});

test("concurrent launches share a probe and both wait for its result", async () => {
  const s = accessSetup();
  const run = async () => {
    const child = spawn(process.execPath, [resolve("dist/session.mjs"), "--cli", "claude", "--", "hi"], {
      cwd: s.tmp, env: { ...s.env, ...s.max }, stdio: "ignore",
    });
    const [status] = await once(child, "close");
    assert.equal(status, 0);
  };
  await Promise.all([run(), run()]);
  assert.equal(s.checks().length, 1);
  assert.deepEqual(s.models(), ["opus", "opus"]);
});
