/** What the launcher does around the real CLI, played here by a script that records how it was run. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { writeExplicitHandoff } from "../src/handoff/fallback.js";
import { sandbox } from "./helpers.js";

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
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...change }));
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
