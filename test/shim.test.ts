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
function shimmed(rest = "", accounts = ["claude:work", "claude:personal"]) {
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
    shim: (args: string[], env: NodeJS.ProcessEnv = {}) => s.run("shim", ["--shim-cli", "claude", "--", ...args], { env }),
    ran: (): Ran[] =>
      existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Ran) : [],
  };
}

test("only a session is managed; help and account commands go straight to the CLI", () => {
  const s = shimmed();
  for (const args of [["--help"], ["-p", "hi", "--version"], ["login"], ["mcp", "list"]]) {
    s.shim(args);
    assert.deepEqual(s.ran().at(-1), { argv: args });
  }
  assert.equal(s.store.listAllLeases().length, 0);
  s.shim(["-p", "hi"]);
  const { lease, account } = s.ran().at(-1)!;
  assert.equal(account, "claude:work");
  assert.equal(s.store.getLease(lease!)?.state, "EXITED");
});

test("a CLI with no account runs without the lease of the session it was started from", () => {
  const s = shimmed("", []);
  s.shim(["-p", "hi"], { HUNGRY_AGENTS_LEASE_ID: "parents", HUNGRY_AGENTS_ACCOUNT_ID: "agy:parents" });
  assert.deepEqual(s.ran(), [{ argv: ["-p", "hi"] }]);
});

test("the launcher's account and tier are used, and a loop of shims is stopped", () => {
  const s = shimmed();
  s.shim(["-p", "hi"], { HUNGRY_AGENTS_FORCE_ACCOUNT: "claude:personal", HUNGRY_AGENTS_TIER: "high" });
  const [{ account, lease }] = s.ran() as [Ran];
  assert.deepEqual([account, s.store.getLease(lease!)?.tier], ["claude:personal", "high"]);

  const looped = s.shim(["-p", "hi"], { HUNGRY_AGENTS_SHIM_DEPTH: "2" });
  assert.deepEqual([looped.status, s.ran().length], [1, 1]);
  assert.match(looped.stderr, /recursive shim loop/);
});

test("a resumed session takes over the handoff, and a child leaves its parent's alone", () => {
  const s = shimmed();
  const parent = s.lease("claude:work");
  writeExplicitHandoff({ store: s.store, lease: parent, summaryMarkdown: "half done" });
  const waiting = () => s.store.listUnclaimedHandoffs(s.tmp).length;
  s.shim(["-p", "hi"], { HUNGRY_AGENTS_PARENT_LEASE_ID: parent.lease_id });
  assert.equal(waiting(), 1);
  s.shim(["-p", "hi"], { HUNGRY_AGENTS_RESUME_LEASE: parent.lease_id });
  assert.equal(waiting(), 0);
});

test("a headless run that is out of quota still finishes its last turn", { timeout: 30_000 }, () => {
  // Longer than the pause after which an idle session would be stopped.
  const s = shimmed(`if (account === "claude:work") {
  store({ state: "FUSED", turn_ended_at_ms: Date.now() });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_500);
}`);
  s.shim(["-p", "hi"]);
  assert.deepEqual(s.ran().map((r) => r.account), ["claude:work", "claude:personal"]);
});

test("a spent CLI that ignores being told to stop is killed, and the session moves", { timeout: 30_000 }, () => {
  const s = shimmed(`if (account === "claude:work") {
  process.on("SIGTERM", () => {});
  store({ state: "FUSED", turn_ended_at_ms: Date.now() - 60_000 });
  setTimeout(() => process.exit(0), 15_000);
}`);
  s.shim(["hi"]);
  const ran = s.ran();
  assert.deepEqual(ran.map((r) => r.account), ["claude:work", "claude:personal"]);
  const { started_at_ms: moved } = s.store.getLease(ran[0]!.lease!)!;
  const killedAfter = moved - s.startedAt;
  assert.ok(killedAfter < 12_000, `took ${killedAfter} ms`);
});

test("a signal reaches the CLI and ends the session, even one due to move", { skip: process.platform === "win32" }, async () => {
  const s = shimmed(`store({ state: "FUSED" });
process.on("SIGTERM", () => { fs.writeFileSync("signalled", ""); process.exit(0); });
setInterval(() => {}, 1000);`);
  const shim = spawn(process.execPath, [resolve("dist/shim.mjs"), "--shim-cli", "claude", "--", "hi"], {
    cwd: s.tmp,
    env: s.env,
    stdio: "ignore",
  });
  const exited = once(shim, "exit");
  try {
    for (let i = 0; i < 200 && s.ran().length === 0; i++) await delay(50);
    shim.kill("SIGTERM");
    await Promise.race([exited, delay(8_000)]);
    assert.ok(existsSync(join(s.tmp, "signalled")));
    assert.notEqual(shim.exitCode, null);
    assert.deepEqual(s.ran().map((r) => r.account), ["claude:work"]);
  } finally {
    shim.kill("SIGKILL");
  }
});
