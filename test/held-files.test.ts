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
import { watchForChildMail } from "../src/hooks/mail-watch.js";
import { runManagedHookPipeline } from "../src/hooks/managed-pipeline.js";
import { SharedOAuth } from "../src/mcp/oauth.js";
import { addSharedServer } from "../src/mcp/registry.js";
import { loadSharedMcp } from "../src/mcp/shared.js";
import { openAgentsStore } from "../src/orchestration/db.js";
import { loadOverageLedger, recordOverageTurnUsd } from "../src/overage/ledger.js";
import { ensureFreshProbesForRouting } from "../src/scheduler/probe-refresh.js";
import { waitForAccount } from "../src/scheduler/recovery.js";
import { underLock, underSlowLock } from "../src/state/file-lock.js";
import { HOUR, mail, sandbox, tempDir, until, writeJson } from "./helpers.js";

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

test("a listing takes no longer for each lease it cannot read", (t) => {
  fastClock(t);
  const s = sandbox();
  for (let i = 0; i < 5; i++) s.lease();
  refuse(t, "readFileSync", /leases/);
  const startedAt = Date.now();
  assert.deepEqual(s.store.listAllLeases(), []);
  assert.ok(Date.now() - startedAt < 1_000);
});

test("an account whose files cannot be read is skipped, and the others are still used", async (t) => {
  fastClock(t);
  const s = sandbox();
  const ids = ["claude:held", "claude:free", "claude:paid"];
  for (const id of ids) {
    s.account(id, id === "claude:paid" ? { included_only: false, max_overage_usd: 10 } : {});
    s.quotaAll(id, 0.1, id === "claude:held" ? 1 : 3);
  }
  assert.equal(s.pick().chosen?.account_id, "claude:held");
  const release = refuse(t, "readFileSync", /quotas.*held/);
  const { chosen, candidates } = s.pick();
  assert.notEqual(chosen?.account_id, "claude:held");
  assert.match(candidates.find((c) => c.account_id === "claude:held")?.disqualify_reason ?? "", /could not be read \(EBUSY/);
  assert.deepEqual(await ensureFreshProbesForRouting(s.config, s.store, s.paths), { refreshed: [], failed: [] });
  // A session that only has this account waits for it, since the file may be let go.
  let now = Date.now();
  const { candidate } = await waitForAccount({
    config: s.config,
    route: async () => ({ ...s.pick(), candidates: s.pick().candidates.filter((c) => c.account_id === "claude:held") }),
    pick: () => undefined,
    log: () => {},
    now: () => now,
    sleep: async (ms) => {
      release();
      now += ms;
    },
  });
  assert.equal(candidate?.account_id, "claude:held");

  // With no included quota left, the paid ledger is read too.
  for (const id of ids) s.quotaAll(id, 1, 3);
  assert.equal(s.pick().chosen?.account_id, "claude:paid");
  refuse(t, "readFileSync", /overage/);
  assert.equal(s.pick().chosen, null);
});

test("a held child lease does not end the wait for the other children", async (t) => {
  const s = sandbox();
  const parent = s.lease().lease_id;
  const agents = openAgentsStore(s.paths);
  t.after(() => agents.close());
  const [held, other] = [1, 2].map((spawn_seq) => {
    const { lease_id } = s.lease("claude:work", { parent_lease_id: parent });
    agents.upsertSpawn({
      spawn_id: lease_id, root_lease_id: parent, parent_lease_id: parent, child_lease_id: lease_id, spawn_seq, terminal_backend: "none",
    });
    return lease_id;
  });
  fastClock(t);
  refuse(t, "readFileSync", new RegExp(held!));
  setTimeout(() => agents.insertMessage(mail(other!, parent, "PR is up", { kind: "result" })), 50);
  assert.match((await watchForChildMail({ leaseId: parent, store: s.store, paths: s.paths, pollMs: 10 })) ?? "", /PR is up/);
});

test("a config change waits out a brief hold on the file it starts from", (t) => {
  fastClock(t);
  const s = sandbox();
  s.account("claude:work");
  s.save();
  refuse(t, "readFileSync", /config\.toml$/, { times: 2 });
  updateConfig(s.paths, (config) => (config.accounts[0]!.tags = ["edited"]));
  assert.deepEqual(loadConfig(s.paths).accounts[0]?.tags, ["edited"]);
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

  writeFileSync(lock, "");
  utimesSync(lock, 0, 0);
  const release = refuse(t, "rmSync", /\.lock$/, { code: "EPERM" });
  assert.throws(() => underLock(file, () => "in"), { code: "EPERM" });
  release();

  refuse(t, "openSync", /\.lock$/, { code: "EPERM" });
  assert.throws(() => underLock(file, () => "in"), { code: "EPERM" });
  const oauth = new SharedOAuth("https://mcp.example.test", tempDir());
  oauth.saveTokens({ access_token: "a", refresh_token: "r", token_type: "bearer", expires_in: 1 });
  await assert.rejects(oauth.refreshIfExpiring(), { code: "EPERM" });
});

test("a holder that was away for too long leaves the next one's lock alone", async () => {
  const lock = join(tempDir(), "state.json.lock");
  const hold = () => {
    const work = Promise.withResolvers<void>();
    return { end: work.resolve, done: underSlowLock(lock, { staleMs: 60_000, waitMs: 5_000 }, () => work.promise) };
  };
  const away = hold();
  utimesSync(lock, 0, 0);
  const next = hold();
  await until("the next one has the lock", () => existsSync(lock) && statSync(lock).mtimeMs > 0);
  away.end();
  await away.done;
  assert.ok(existsSync(lock));
  next.end();
  await next.done;
  assert.equal(existsSync(lock), false);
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

test("mail is not marked as read before the hook has done its waiting", (t) => {
  const s = sandbox();
  const { lease_id } = s.lease(s.account("agy:work").id);
  s.store.updateLease(lease_id, (l) => (l.pending_notice = "PENDING"));
  const agents = openAgentsStore(s.paths);
  t.after(() => agents.close());
  agents.insertMessage(mail("child", lease_id, "PR is up", { kind: "result" }));
  const unread: number[] = [];
  const real = fs.renameSync;
  const watched = mock.method(fs, "renameSync", (from: string, to: string) => {
    unread.push(agents.countUnread(lease_id));
    real(from, to);
  });
  syncBuiltinESMExports();
  const { systemNotice } = runManagedHookPipeline({
    leaseId: lease_id, input: { event: "PreInvocation", leaseId: lease_id, cwd: s.tmp }, config: s.config, store: s.store, paths: s.paths, harness: "agy",
  });
  watched.mock.restore();
  syncBuiltinESMExports();
  assert.match(systemNotice ?? "", /PENDING[\s\S]*PR is up/);
  assert.deepEqual([...new Set(unread)], [1]);
  assert.equal(agents.countUnread(lease_id), 0);
});

/** A turn that ends because the quota is spent, while writes to `held` are refused. */
function spentTurn(t: TestContext, held: RegExp) {
  fastClock(t);
  const s = sandbox();
  const account = s.account("claude:work");
  s.quotaAll(account.id, 0.4, 3);
  const { lease_id } = s.lease(account.id);
  refuse(t, "renameSync", held);
  const input = { event: "StopFailure" as const, leaseId: lease_id, cwd: s.tmp, failureError: "rate_limit", failureMessage: "You've hit your usage limit" };
  assert.throws(() =>
    runManagedHookPipeline({ leaseId: lease_id, input, config: s.config, store: s.store, paths: s.paths, harness: "claude" }),
  );
  return { lease: s.store.getLease(lease_id)!, quota: s.store.getAccountQuotaFile(account.id)! };
}

test("a turn that ends on a spent quota moves the session even if the quota file is held", (t) => {
  const { lease } = spentTurn(t, /quotas/);
  assert.equal(lease.state, "ROLLING_OVER");
  assert.ok(lease.turn_ended_at_ms);
});

test("a spent quota is recorded for the account even if the lease is held", (t) => {
  const { lease, quota } = spentTurn(t, /leases/);
  assert.equal(lease.state, "ACTIVE");
  assert.ok(quota.quota_exhausted_until_ms! > Date.now());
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

test("a Claude refresh that may take long is not taken for a dead one", async (t) => {
  const s = sandbox();
  const account = s.account("claude:work", { collector_options: { timeout_ms: 60_000 } });
  const profile = tempDir();
  account.env["CLAUDE_CONFIG_DIR"] = profile;
  const lock = join(profile, ".credentials.refresh.lock");
  writeFileSync(lock, "");
  const age = (seconds: number) => utimesSync(lock, now / 1000 - seconds, now / 1000 - seconds);
  let now = Date.now();
  const clock = mock.method(Date, "now", () => (now += 1_000));
  t.after(() => clock.mock.restore());
  age(130);
  await assert.rejects(ensureClaudeOAuthFresh(account), /Timed out/);
  age(200);
  await ensureClaudeOAuthFresh(account);
  assert.equal(existsSync(lock), false);
});
