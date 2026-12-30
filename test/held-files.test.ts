/** Files another process holds, which Windows refuses to open, replace or delete, and locks nobody gives back. */
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import { ensureClaudeOAuthFresh } from "../src/collectors/claude-oauth-refresh.js";
import { probeAndRecordAccounts } from "../src/collectors/index.js";
import { loadConfig, updateConfig } from "../src/config/schema.js";
import { writeFileAtomic } from "../src/files.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { SharedOAuth } from "../src/mcp/oauth.js";
import { addSharedServer } from "../src/mcp/registry.js";
import { loadSharedMcp } from "../src/mcp/shared.js";
import { loadOverageLedger, recordOverageTurnUsd } from "../src/overage/ledger.js";
import { underLock, underSlowLock } from "../src/state/file-lock.js";
import { HOUR, sandbox, tempDir, writeJson } from "./helpers.js";

type Refusable = "readFileSync" | "renameSync" | "rmSync" | "openSync";

/** Refuses `op` on paths that match, `times` times, as Windows does for a file someone holds. */
function refuse(t: TestContext, op: Refusable, path: RegExp, { times = Infinity, code = "EBUSY" } = {}) {
  const real = fs[op] as (...args: unknown[]) => unknown;
  let left = times;
  const held = mock.method(fs, op, (...args: unknown[]) => {
    const target = String(op === "renameSync" ? args[1] : args[0]);
    if (path.test(target) && left-- > 0) throw Object.assign(new Error(`${code}: ${op} ${target}`), { code });
    return real(...args);
  });
  const release = () => {
    held.mock.restore();
    syncBuiltinESMExports();
  };
  syncBuiltinESMExports();
  t.after(release);
  return release;
}

/** Has every short sleep take no time but count as `stepMs`. */
function fastClock(t: TestContext, stepMs = 100) {
  let now = Date.now();
  const mocks = [
    mock.method(Date, "now", () => now),
    mock.method(Atomics, "wait", () => ((now += stepMs), "timed-out")),
  ];
  t.after(() => mocks.forEach((m) => m.mock.restore()));
}

test("a store write waits out a brief hold, and changes nothing when the hold lasts", (t) => {
  fastClock(t);
  const s = sandbox();
  const spend = (messageId: string) =>
    recordOverageTurnUsd({ paths: s.paths, accountId: "claude:work", messageId, usd: 1 });
  const spent = () => loadOverageLedger(s.paths, "claude:work").attributed_usd;
  const { lease_id } = s.lease();
  spend("m1");
  for (const op of ["readFileSync", "renameSync"] as const) {
    const before = spent();
    const brief = refuse(t, op, /\.json$/, { times: 2 });
    spend(op);
    assert.ok(s.store.updateLease(lease_id, (l) => l.billed_message_ids.push(op)));
    brief();
    assert.equal(spent(), before + 1);

    const lasting = refuse(t, op, /\.json$/);
    assert.throws(() => spend("never"), { code: "EBUSY" });
    assert.throws(() => s.store.updateLease(lease_id, (l) => l.billed_message_ids.push("never")), { code: "EBUSY" });
    lasting();
    assert.equal(spent(), before + 1);
  }
  assert.deepEqual(s.store.getLease(lease_id)!.billed_message_ids, ["readFileSync", "renameSync"]);
});

test("a lease nobody can read is left out of the list, which goes on", (t) => {
  fastClock(t);
  const s = sandbox();
  const [held, other] = [s.lease().lease_id, s.lease().lease_id];
  refuse(t, "readFileSync", new RegExp(held));
  assert.deepEqual(s.store.listAllLeases().map((l) => l.lease_id), [other]);
});

test("a leftover that cannot be deleted does not hide how the write ended", (t) => {
  fastClock(t);
  const file = join(tempDir(), "state.json");
  refuse(t, "rmSync", /\.(lock|tmp)$/, { code: "EPERM" });
  assert.equal(underLock(file, () => "done"), "done");
  refuse(t, "renameSync", /state\.json$/);
  assert.throws(() => writeFileAtomic(file, "x"), { code: "EBUSY" });
});

test("waiting for a lock ends: when it is refused, held too long, or left by a dead process", async (t) => {
  fastClock(t);
  const file = join(tempDir(), "state.json");
  const lock = `${file}.lock`;
  writeFileSync(lock, "");
  // In the future, so it never looks old: its holder is alive.
  utimesSync(lock, Date.now() / 1000 + 3600, Date.now() / 1000 + 3600);
  assert.throws(() => underLock(file, () => "in"), /Timed out waiting for .*state\.json\.lock/);
  await assert.rejects(underSlowLock(lock, { staleMs: 1, waitMs: -1 }, async () => "in"), /Timed out/);
  utimesSync(lock, 0, 0);
  assert.equal(await underSlowLock(lock, { staleMs: 60_000, waitMs: 5_000 }, async () => "in"), "in");
  assert.equal(existsSync(lock), false);
  mkdirSync(lock); // as older versions made it
  utimesSync(lock, 0, 0);
  assert.equal(await underSlowLock(lock, { staleMs: 60_000, waitMs: 5_000 }, async () => "in"), "in");

  refuse(t, "openSync", /\.lock$/, { code: "EPERM" });
  assert.throws(() => underLock(file, () => "in"), { code: "EPERM" });
  const oauth = new SharedOAuth("https://mcp.example.test", tempDir());
  oauth.saveTokens({ access_token: "a", refresh_token: "r", token_type: "bearer", expires_in: 1 });
  await assert.rejects(oauth.refreshIfExpiring(), { code: "EPERM" });
});

test("replacing a file keeps the mode it had", { skip: process.platform === "win32" }, () => {
  const file = join(tempDir(), "settings.json");
  writeFileSync(file, "{}", { mode: 0o600 });
  writeFileAtomic(file, "{ }");
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("a quota warning is given again when noting that it was given fails", (t) => {
  fastClock(t);
  const s = sandbox();
  const account = s.account("agy:work");
  s.quotaAll(account.id, 0.87, 3);
  const { lease_id } = s.lease(account.id);
  s.store.updateLease(lease_id, (l) => (l.pending_notice = "PENDING"));
  const hook = () =>
    runManagedHookPipeline({
      leaseId: lease_id, input: { event: "PreInvocation", leaseId: lease_id, cwd: s.tmp }, config: s.config, store: s.store, paths: s.paths, harness: "agy",
    }).systemNotice ?? "";
  // The first write of the event records the state; only the one after it is refused.
  const real = fs.renameSync;
  const held = mock.method(fs, "renameSync", (from: string, to: string) => {
    if (readFileSync(from, "utf8").includes("notified_state")) throw Object.assign(new Error("held"), { code: "EPERM" });
    real(from, to);
  });
  syncBuiltinESMExports();
  const first = hook();
  held.mock.restore();
  syncBuiltinESMExports();
  for (const notice of [first, hook()]) {
    assert.match(notice, /handoff/i);
    assert.match(notice, /PENDING/);
  }
  assert.equal(hook(), "");
});

test("a turn that ends on a spent quota moves the session even if the quota file is held", (t) => {
  fastClock(t);
  const s = sandbox();
  const account = s.account("claude:work");
  s.quotaAll(account.id, 0.4, 3);
  const { lease_id } = s.lease(account.id);
  refuse(t, "renameSync", /quotas/);
  const input = { event: "StopFailure" as const, leaseId: lease_id, cwd: s.tmp, failureError: "rate_limit", failureMessage: "You've hit your usage limit" };
  assert.throws(() =>
    runManagedHookPipeline({ leaseId: lease_id, input, config: s.config, store: s.store, paths: s.paths, harness: "claude" }),
  );
  const lease = s.store.getLease(lease_id)!;
  assert.equal(lease.state, "ROLLING_OVER");
  assert.ok(lease.turn_ended_at_ms);
});

test("what a probe discovers is added to the config as it is by then", async (t) => {
  const s = sandbox();
  const account = s.account("claude:work", { included_only: false });
  account.env["CLAUDE_CODE_OAUTH_TOKEN"] = "sk-ant-oat01-test-token";
  s.save();
  const asked = mock.method(globalThis, "fetch", async () => {
    // Someone signs in to another account, and edits this one, while the provider answers.
    const other = structuredClone({ ...account, id: "claude:other", name: "other" });
    updateConfig(s.paths, (config) => {
      config.accounts[0]!.tags = ["edited"];
      config.accounts.push(other);
    });
    return Response.json({ five_hour: { utilization: 1 }, seven_day: { utilization: 1 }, extra_usage: { is_enabled: true } });
  });
  t.after(() => asked.mock.restore());
  await probeAndRecordAccounts(s.config, s.store, s.paths, account.id);
  const [probed, other] = loadConfig(s.paths).accounts;
  assert.deepEqual([probed?.included_only, probed?.tags, other?.id], [true, ["edited"], "claude:other"]);
});

test("servers added at once are all kept", async (t) => {
  const { paths } = sandbox();
  const asked = mock.method(globalThis, "fetch", async () => Response.json({}));
  t.after(() => asked.mock.restore());
  const add = (name: string, url = `https://${name}.test`, force = false) =>
    addSharedServer(paths, { name, server: { url }, tags: [], force });
  await Promise.all([add("one"), add("two")]);
  assert.deepEqual(Object.keys(loadSharedMcp(paths)).sort(), ["one", "two"]);
  assert.match(await add("one"), /^unchanged/);
  await assert.rejects(add("one", "https://else.test"), /already exists/);
  await add("one", "https://else.test", true);
  assert.equal(loadSharedMcp(paths)["one"]?.url, "https://else.test");
});

test("a Claude refresh clears a dead process's lock, and stores the new token though the file is held", async (t) => {
  const s = sandbox();
  const account = s.account("claude:work");
  const profile = tempDir();
  account.env["CLAUDE_CONFIG_DIR"] = profile;
  const file = writeJson(join(profile, ".credentials.json"), {
    claudeAiOauth: { accessToken: "sk-ant-old", refreshToken: "old", expiresAt: Date.now() - HOUR },
  });
  const lock = join(profile, ".credentials.refresh.lock");
  writeFileSync(lock, "");
  utimesSync(lock, 0, 0);
  const asked = mock.method(globalThis, "fetch", async () =>
    Response.json({ access_token: "sk-ant-new", refresh_token: "new", expires_in: 3600 }),
  );
  t.after(() => asked.mock.restore());
  refuse(t, "renameSync", /\.credentials\.json$/, { times: 3 });
  await ensureClaudeOAuthFresh(account);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).claudeAiOauth.refreshToken, "new");
  assert.deepEqual(readdirSync(profile), [".credentials.json"]);
});
