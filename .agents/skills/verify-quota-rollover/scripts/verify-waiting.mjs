#!/usr/bin/env node
/**
 * Verifies waiting for quota: `waitForAccount` and `nextRecovery` in
 * `src/scheduler/recovery.ts`, driven through their real callers.
 *
 * 1. Bundles live `src/` into `os.tmpdir()`, so uncommitted edits are checked.
 * 2. Runs the real `moveSession` (leaveAccount, heldAccounts, routeWorkForTier,
 *    the Claude collector, selectAccount, moveLease) on a fake clock against a
 *    fake provider on 127.0.0.1. Only `delay` in recovery.ts is replaced.
 * 3. Compares each wait with an independent model of which account a fresh look
 *    would accept, over fast-check worlds grouped into families by what frees
 *    the account.
 * 4. Replays each family's counterexample on an unmodified `dist/session.mjs`,
 *    with only that process's clock, sleep and `fetch` guarded by a preload.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import * as esbuild from "esbuild";
import * as fc from "fast-check";

// Nothing of a surrounding managed session, or of the user's sign-ins, may leak in.
for (const key of Object.keys(process.env)) {
  if (/^(HUNGRY_AGENTS|REX|CLAUDE|ANTHROPIC)_|^(GROK_HOME|CODEX_HOME)$/.test(key)) delete process.env[key];
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY_MIN = 24 * 60;
/** Fixed, and 10 hours before a month ends, so a paid budget can renew during a wait. */
const T0 = Date.parse("2026-12-31T14:00:00Z");
const HORIZON_MS = 30 * HOUR;
/** How long a provider takes to answer. Without it a reading would be exactly 5m old at the next look, which no real one is. */
const ANSWER_MS = 200;
/** The hold a left account must stay out for. Stated here, not read from src. */
const HOLD_MS = 15 * MIN;
/** Shortest gap between two looks, unless a hold ends sooner. */
const MIN_GAP_MS = 30 * SEC;
/** Shortest gap between two questions to one provider. */
const PROBE_GAP_MS = 5 * MIN;
const TIER = "medium";
const WINDOWS = { "5h": 5 * HOUR, "7d": 168 * HOUR };

const PROPERTIES = {
  WakesWhenFree:
    "A waiting session takes an account within the wake bound of that account becoming usable (not held, not busy, provider answering, and use below its limit and pace), and does not give up while one will become usable without anyone acting.",
  NeverPicksHeld: "A waiting session never takes an account it left less than 15 minutes ago.",
  NeverBusyLoops:
    "Looks are at least 30s apart unless a hold ends between them, every sleep is 1ms to 30s, and one provider is asked at most every 5 minutes and never during its cooldown.",
};

const HELP = `Usage: node --disable-warning=ExperimentalWarning .agents/skills/verify-quota-rollover/scripts/verify-waiting.mjs [options]

Verifies waiting for quota against live src/ code on a fake clock.

Options:
  --rule <name>          Check one property (${Object.keys(PROPERTIES).join(" | ")})
  --family <name>        Run one family of worlds (see FAMILIES in the script)
  --runs <n>             fast-check runs per family (default: 60)
  --seed <n>             fast-check seed (default: 424242)
  --bound-minutes <n>    Wake bound (default: 6: the 5m retry, 30s padding and one 30s sleep)
  --no-replay            Skip replays on dist/session.mjs
  --json                 Print a JSON report
  --help, -h             Show this help

Exit codes: 0 all hold, 1 a property fails, 2 bad arguments or src/ no longer matches this script.`;

const { values: flags } = parseCli();
const BOUND_MS = Number(flags["bound-minutes"]) * MIN;

function parseCli() {
  try {
    const parsed = parseArgs({
      options: {
        rule: { type: "string" },
        family: { type: "string" },
        runs: { type: "string", default: "60" },
        seed: { type: "string", default: "424242" },
        "bound-minutes": { type: "string", default: "6" },
        "no-replay": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
    const { rule, runs, seed, "bound-minutes": bound } = parsed.values;
    if (rule && !(rule in PROPERTIES)) throw new Error(`Unknown --rule "${rule}"`);
    if (!(Number.isInteger(Number(runs)) && Number(runs) > 0)) throw new Error("--runs must be a positive integer");
    if (!Number.isInteger(Number(seed))) throw new Error("--seed must be an integer");
    if (!(Number(bound) > 0)) throw new Error("--bound-minutes must be positive");
    return parsed;
  } catch (err) {
    console.error(`${err.message}\n\n${HELP}`);
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// Compiling src/

async function compile(scratch) {
  const entry = join(REPO_ROOT, "src/launch/session-entry.ts");
  const source = readFileSync(entry, "utf8");
  const recovery = readFileSync(join(REPO_ROOT, "src/scheduler/recovery.ts"), "utf8");
  if (
    !source.includes("async function moveSession(") ||
    !source.includes("runSession().catch(") ||
    !recovery.includes('from "node:timers/promises"')
  ) {
    throw new Error("src/launch/session-entry.ts or src/scheduler/recovery.ts changed shape; update verify-waiting.mjs");
  }
  const shared = {
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    absWorkingDir: REPO_ROOT,
    external: ["node:*", "node-pty"],
    logLevel: "silent",
  };
  const seams = {
    name: "waiting-seams",
    setup(build) {
      build.onLoad({ filter: /[/\\]launch[/\\]session-entry\.ts$/ }, () => ({
        loader: "ts",
        resolveDir: dirname(entry),
        contents: source.replace("runSession().catch(", "export { moveSession }; if (false) runSession().catch("),
      }));
      build.onResolve({ filter: /^node:timers\/promises$/ }, ({ importer }) =>
        /[/\\]scheduler[/\\]recovery\.ts$/.test(importer) ? { path: "sleep", namespace: "fake-sleep" } : null,
      );
      build.onLoad({ filter: /.*/, namespace: "fake-sleep" }, () => ({
        contents: "export const setTimeout = (ms) => globalThis.__haSleep(ms);",
      }));
      // Every look asks git which project this is. The answer never changes here, so git is started once.
      build.onResolve({ filter: /git\/exec\.js$/ }, ({ importer }) =>
        /[/\\]project[/\\]resolve\.ts$/.test(importer) ? { path: "git", namespace: "git-once" } : null,
      );
      build.onLoad({ filter: /.*/, namespace: "git-once" }, () => ({
        resolveDir: REPO_ROOT,
        contents: `
          import { gitConfigGet as get, gitOutput as output } from "./src/git/exec.ts";
          const known = new Map();
          const once = (ask) => (...args) => {
            const key = JSON.stringify(args);
            if (!known.has(key)) known.set(key, ask(...args));
            return known.get(key);
          };
          export const gitConfigGet = once(get);
          export const gitOutput = once(output);`,
      }));
    },
  };
  const apiFile = join(scratch, "api.mjs");
  await Promise.all([
    esbuild.build({
      ...shared,
      outfile: apiFile,
      plugins: [seams],
      stdin: {
        loader: "ts",
        resolveDir: REPO_ROOT,
        contents: `
          export { buildDefaultAccountSpec } from "./src/config/mutate.ts";
          export { createEmptyConfig, saveConfig } from "./src/config/schema.ts";
          export { moveSession } from "./src/launch/session-entry.ts";
          export { recordOverageTurnUsd } from "./src/overage/ledger.ts";
          export { resolveHungryPaths } from "./src/paths.ts";
          export { probeStampPath } from "./src/scheduler/probe-stamp.ts";
          export { waitForAccount } from "./src/scheduler/recovery.ts";
          export { routeWorkForTier } from "./src/session/routed-launcher.ts";
          export { heldAccounts, leaveAccount, pickRequestedMove, readSessionTask } from "./src/session/rotation.ts";
          export { FsStateStore } from "./src/state/fs-store.ts";
        `,
      },
    }),
    esbuild.build({
      ...shared,
      entryPoints: {
        cli: join(REPO_ROOT, "src/cli/main.ts"),
        session: entry,
        hook: join(REPO_ROOT, "src/hooks/hook-entry.ts"),
        mcp: join(REPO_ROOT, "src/mcp/mcp-entry.ts"),
      },
      outdir: join(scratch, "dist"),
      outExtension: { ".js": ".mjs" },
    }),
  ]);
  return { api: await import(pathToFileURL(apiFile).href), apiFile, distDir: join(scratch, "dist") };
}

// ---------------------------------------------------------------------------
// The world: what is true at the provider. All times are minutes from the start.

const during = (span, minute) => span !== null && minute >= span.from && minute < span.from + span.length;

/** What the provider counts for one window at a moment. */
function truthOf(account, id, atMs) {
  const minute = (atMs - T0) / MIN;
  const { used, resetsIn } = account.windows[id];
  const wentBack = minute >= resetsIn || (account.resetsEarlyAt !== null && minute >= account.resetsEarlyAt);
  return wentBack ? { used: 0, resetsAtMs: null } : { used: used / 100, resetsAtMs: T0 + resetsIn * MIN };
}

/** Whether included quota would let the account in, from the documented limits rather than from src. */
function hasIncludedQuota(account, atMs) {
  return Object.entries(WINDOWS).every(([id, lengthMs]) => {
    const { used, resetsAtMs } = truthOf(account, id, atMs);
    if (used >= 0.9) return false;
    if (id === "5h") return true;
    const elapsed = resetsAtMs === null ? 0 : 1 - Math.min(lengthMs, resetsAtMs - atMs) / lengthMs;
    return used < Math.min(0.9, 0.9 * elapsed + 0.15);
  });
}

const sameMonth = (a, b) => new Date(a).toISOString().slice(0, 7) === new Date(b).toISOString().slice(0, 7);

function hasPaidBudget(account, atMs) {
  const { budget, windows } = account;
  if (!budget) return false;
  const spent = sameMonth(T0, atMs) ? budget.spent : 0;
  return spent < budget.cap && Object.keys(windows).some((id) => truthOf(account, id, atMs).used >= 1);
}

/** Whether the config names the account yet. */
const isAdded = ({ addedAt }, atMs) => (atMs - T0) / MIN >= (addedAt ?? 0);

/** Whether someone looking right now could start on the account, holds aside. */
function answersNow(account, atMs) {
  const minute = (atMs - T0) / MIN;
  const { outage, throttled, signedOut, busyUntil } = account;
  return isAdded(account, atMs) && !during(outage, minute) && !during(throttled, minute) && !during(signedOut, minute) && minute >= busyUntil;
}

const heldUntilMs = ({ leftAgo }) => (leftAgo === null ? 0 : T0 - leftAgo * MIN + HOLD_MS);

/** Indexes of the accounts a waiting session could take now. */
function usableNow(world, atMs) {
  const accounts = world.accounts.map((account, index) => ({ account, index }));
  const open = accounts.filter(({ account }) => answersNow(account, atMs));
  const free = open.filter(({ account }) => hasIncludedQuota(account, atMs));
  const inReach = free.filter(({ account }) => heldUntilMs(account) <= atMs);
  // Paid use is a last resort, so an included account that is only held is worth its few minutes.
  const paid = free.length > 0 ? [] : open.filter(({ account }) => hasPaidBudget(account, atMs) && heldUntilMs(account) <= atMs);
  return [...inReach, ...paid].map(({ index }) => index);
}

const nameOf = (index) => `claude:a${index}`;

/** Answers as Anthropic's usage endpoint does. The caller's fake time comes in a header or from `clock`. */
async function startProvider(clock) {
  const worlds = new Map();
  const server = createServer((req, res) => {
    const [, worldId, index] = /sk-ant-(\w+)-(\d+)/.exec(req.headers.authorization ?? "") ?? [];
    const world = worlds.get(worldId);
    if (!world) return void res.writeHead(404).end();
    const account = world.accounts[Number(index)];
    const atMs = Number(req.headers["x-fake-now"] ?? clock());
    const minute = (atMs - T0) / MIN;
    world.onAsk?.(Number(index), atMs);
    const answer = (status, body, headers = {}) =>
      res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    if (during(account.outage, minute)) return answer(503, {});
    if (during(account.throttled, minute)) return answer(429, {}, { "retry-after": "0" });
    if (during(account.signedOut, minute)) return answer(401, { error: { message: "token rejected" } });
    const usage = (id) => {
      const { used, resetsAtMs } = truthOf(account, id, atMs);
      return { utilization: used * 100, resets_at: resetsAtMs && new Date(resetsAtMs).toISOString() };
    };
    return answer(200, { five_hour: usage("5h"), seven_day: usage("7d") });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { worlds, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** Puts a world's accounts, last readings, sessions and spend on disk with the real store. */
function install(api, world, worldId, dir, providerUrl) {
  const dirs = {
    USERPROFILE: dir,
    APPDATA: join(dir, "AppData", "Roaming"),
    LOCALAPPDATA: join(dir, "AppData", "Local"),
    HUNGRY_AGENTS_CONFIG_DIR: join(dir, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(dir, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(dir, "state"),
  };
  mkdirSync(dir, { recursive: true });
  const paths = api.resolveHungryPaths(dirs, process.platform, dir);
  const store = new api.FsStateStore(paths);
  const config = api.createEmptyConfig();
  const lease = (accountId, more = {}) =>
    store.createLease({
      account_id: accountId,
      cli: "claude",
      tier: TIER,
      pid: process.pid,
      worktree_path: dir,
      grace_remaining: 0,
      now_ms: T0 - 60 * MIN,
      ...more,
    });
  const busyLeases = world.accounts.map((account, index) => {
    const id = nameOf(index);
    const spec = api.buildDefaultAccountSpec({
      cli: "claude",
      name: `a${index}`,
      hardLimit: 0.9,
      defaults: config.defaults,
      paths,
      ...(account.busyUntil > 0 ? { maxConcurrency: 1 } : {}),
    });
    spec.collector_options = { base_url: providerUrl, timeout_ms: 5_000 };
    spec.env = { CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-${worldId}-${index}` };
    if (account.budget) spec.max_overage_usd = account.budget.cap;
    config.accounts.push(spec);

    const readAtMs = account.readAgo === null ? null : T0 - account.readAgo * MIN;
    if (readAtMs !== null) {
      store.recordAccountQuotes(
        id,
        Object.keys(WINDOWS).map((windowId) => {
          const { used, resetsAtMs } = truthOf(account, windowId, readAtMs);
          return {
            account_id: id,
            window_id: windowId,
            probed_at_ms: readAtMs,
            utilization: used,
            resets_at_ms: resetsAtMs,
            status: "ok",
            latency_ms: 1,
          };
        }),
      );
      const stamp = api.probeStampPath(paths, id);
      writeFileSync(stamp, String(readAtMs));
      utimesSync(stamp, readAtMs / 1000, readAtMs / 1000);
    }
    if (account.budget?.spent) {
      api.recordOverageTurnUsd({ paths, accountId: id, messageId: "m1", usd: account.budget.spent, nowMs: T0 - MIN });
    }
    if (account.toolCalls > 0) {
      // What another session's hooks record between readings, at the real cost per call.
      const { lease_id } = lease(id);
      store.recordOptimisticTurnOnLease({
        lease_id,
        window_ids: Object.keys(WINDOWS),
        delta_utilization: account.toolCalls * spec.models[TIER].optimistic_turn_cost * 0.5,
        now_ms: T0 - 1,
      });
      store.updateLease(lease_id, (l) => Object.assign(l, { state: "EXITED", ended_at_ms: T0 }));
    }
    return account.busyUntil > 0 ? lease(id).lease_id : null;
  });
  api.saveConfig(config, paths);
  const fullConfig = readFileSync(paths.configFile, "utf8");
  // `hungry-agents login` for a new account adds it to the config, partway through the wait.
  const additions = world.accounts.flatMap(({ addedAt }) =>
    addedAt === null ? [] : [{ atMs: T0 + addedAt * MIN, kind: "add", file: paths.configFile, text: fullConfig }],
  );
  config.accounts = config.accounts.filter((_, i) => world.accounts[i].addedAt === null);
  api.saveConfig(config, paths);
  return { dirs, paths, store, config, lease, busyLeases, additions };
}

/** Things other people and sessions do while this one waits. */
function eventsOf(world, { busyLeases, additions }) {
  return world.accounts
    .flatMap((account, index) => [
      ...(busyLeases[index] ? [{ atMs: T0 + account.busyUntil * MIN, kind: "exit", lease: busyLeases[index] }] : []),
      // `hungry-agents login` ends with forgetAuthFailure.
      ...(account.signedOut?.byLogin
        ? [{ atMs: T0 + (account.signedOut.from + account.signedOut.length) * MIN, kind: "login", id: nameOf(index) }]
        : []),
    ])
    .concat(additions)
    .sort((a, b) => a.atMs - b.atMs);
}

function applyEvent(store, event) {
  if (event.kind === "add") return void writeFileSync(event.file, event.text);
  if (event.kind === "login") return void store.forgetAuthFailure(event.id);
  store.updateLease(event.lease, (l) => Object.assign(l, { state: "EXITED", ended_at_ms: event.atMs }));
}

// ---------------------------------------------------------------------------
// One wait, in process, on the fake clock

class Broken extends Error {
  constructor(property, message, detail = {}) {
    super(message);
    Object.assign(this, { property, detail });
  }
}
class HorizonReached extends Error {}

const clockText = (atMs) => {
  const minutes = (atMs - T0) / MIN;
  return minutes >= 60 ? `+${(minutes / 60).toFixed(1)}h` : `+${minutes.toFixed(1)}m`;
};

const realNow = Date.now;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (new URL(url).hostname !== "127.0.0.1") throw new Error(`verify-waiting allows no network: ${url}`);
  return realFetch(url, init);
};
let fakeNow = T0;

/** Notes which accounts have been usable, and for how long without a break. */
function wakeWatch(world) {
  const since = world.accounts.map(() => null);
  return (cooldownEnds) => {
    // After a 429 we must not ask until the cooldown ends, so nobody could know any sooner.
    const usable = usableNow(world, fakeNow).filter((i) => (cooldownEnds[i] ?? 0) <= fakeNow);
    since.forEach((at, i) => (since[i] = usable.includes(i) ? (at ?? fakeNow) : null));
    const overdue = since.findIndex((at) => at !== null && fakeNow - at > BOUND_MS);
    return overdue === -1 ? null : { index: overdue, sinceMs: since[overdue] };
  };
}

function checkLooks(world, looks, asked) {
  const holdEnds = world.accounts.map(heldUntilMs);
  for (let i = 1; i < looks.length; i++) {
    const [before, at] = [looks[i - 1], looks[i]];
    if (at - before < MIN_GAP_MS && !holdEnds.some((end) => end > before && end <= at)) {
      throw new Broken("NeverBusyLoops", `looked again after ${at - before}ms, at ${clockText(at)}`);
    }
  }
  const early = asked.find((a) => a.tooEarly);
  if (early) throw new Broken("NeverBusyLoops", `asked ${nameOf(early.index)}'s provider during its cooldown, at ${clockText(early.atMs)}`);
  for (const [index] of world.accounts.entries()) {
    const times = asked.filter((a) => a.index === index).map((a) => a.atMs);
    const tooSoon = times.findIndex((at, i) => i > 0 && at - times[i - 1] < PROBE_GAP_MS);
    if (tooSoon !== -1) {
      throw new Broken("NeverBusyLoops", `asked ${nameOf(index)}'s provider twice within 5m, at ${clockText(times[tooSoon])}`);
    }
  }
}

/** Whether some account comes back with nobody signing in or changing anything. */
function comesBackAlone(world, fromMs) {
  for (let at = fromMs; at <= T0 + HORIZON_MS; at += 5 * MIN) {
    const back = usableNow(world, at).find((i) => !world.accounts[i].signedOut?.byLogin && world.accounts[i].addedAt === null);
    if (back !== undefined) return { index: back, atMs: at };
  }
  return null;
}

let runs = 0;
let looksTotal = 0;
let minGapSeen = Infinity;

/** Runs one real wait and throws `Broken` when a property in `checked` fails; the others do not cut it short. */
async function runWait(ctx, world, checked) {
  const { api, provider, scratch } = ctx;
  const worldId = `w${runs++}`;
  const dir = join(scratch, "worlds", worldId);
  fakeNow = T0;
  const site = install(api, world, worldId, dir, provider.url);
  const { paths, store, config } = site;
  const asked = [];
  let cooldownEnds = [];
  provider.worlds.set(worldId, {
    ...world,
    onAsk: (index, atMs) => {
      asked.push({ index, atMs, tooEarly: atMs < (cooldownEnds[index] ?? 0) });
      fakeNow += ANSWER_MS;
    },
  });
  const events = eventsOf(world, site);
  const overdue = wakeWatch(world);
  const looks = [];
  const reap = store.reapDeadLeases.bind(store);
  store.reapDeadLeases = (...args) => {
    // selectAccount calls this once per look.
    looks.push(fakeNow);
    if (looks.length > 40 && looks.at(-40) === fakeNow) throw new Broken("NeverBusyLoops", "40 looks without any time passing");
    return reap(...args);
  };
  let looksSettled = -1;
  /** Once after each look: what it left on disk that the watch and the next look need. */
  const settle = () => {
    if (looksSettled === looks.length) return;
    looksSettled = looks.length;
    cooldownEnds = config.accounts.map(({ id }) => store.getAccountQuotaFile(id)?.rate_limit?.retry_at_ms ?? 0);
    for (const { id } of config.accounts) {
      const file = api.probeStampPath(paths, id);
      if (!statSync(file, { throwIfNoEntry: false })) continue;
      const at = Number(readFileSync(file, "utf8")) / 1000;
      utimesSync(file, at, at); // its mtime is read as the time of asking, so it follows the fake clock
    }
  };
  globalThis.__haSleep = async (ms) => {
    settle();
    if (!(ms > 0 && ms <= 30 * SEC)) throw new Broken("NeverBusyLoops", `slept for ${ms}ms`);
    fakeNow += ms;
    while (events[0]?.atMs <= fakeNow) applyEvent(store, events.shift());
    const late = overdue(cooldownEnds);
    if (late && checked.includes("WakesWhenFree")) {
      throw new Broken(
        "WakesWhenFree",
        `${nameOf(late.index)} was usable from ${clockText(late.sinceMs)}, and the session still slept at ${clockText(fakeNow)}`,
        { index: late.index, freeAtMs: late.sinceMs },
      );
    }
    if (fakeNow > T0 + HORIZON_MS) throw new HorizonReached();
  };

  const write = process.stderr.write;
  const lines = [];
  process.stderr.write = (line) => (lines.push(String(line).trim()), true);
  Date.now = () => fakeNow;
  let taken;
  try {
    taken = await (world.mode === "dispatch" ? dispatchWait(api, site) : moveWait(api, site, world));
  } catch (err) {
    if (err instanceof Broken) err.lines = lines;
    if (!(err instanceof HorizonReached)) throw err;
  } finally {
    Date.now = realNow;
    process.stderr.write = write;
    provider.worlds.delete(worldId);
    rmSync(dir, { recursive: true, force: true });
    looksTotal += looks.length;
    for (let i = 1; i < looks.length; i++) minGapSeen = Math.min(minGapSeen, looks[i] - looks[i - 1]);
  }
  checkLooks(world, looks, asked);
  if (taken === undefined) return "horizon";
  if (taken === null) {
    const back = comesBackAlone(world, fakeNow);
    if (back && checked.includes("WakesWhenFree")) {
      const why = `gave up at ${clockText(fakeNow)}, though ${nameOf(back.index)} was usable again at ${clockText(back.atMs)}`;
      throw Object.assign(new Broken("WakesWhenFree", why, { index: back.index, freeAtMs: back.atMs, gaveUp: true }), { lines });
    }
    return "gave up";
  }
  const account = world.accounts[Number(taken.slice("claude:a".length))];
  if (world.mode === "move" && heldUntilMs(account) > fakeNow) {
    throw new Broken("NeverPicksHeld", `took ${taken} at ${clockText(fakeNow)}, held until ${clockText(heldUntilMs(account))}`);
  }
  return "moved";
}

/** As a spent session does: the real moveSession, from leaving the account to moving the lease. */
async function moveWait(api, { store, config, lease }, world) {
  const opened = lease(nameOf(0));
  store.updateLease(opened.lease_id, (l) => {
    l.state = "ROLLING_OVER";
    l.left_accounts = world.accounts.flatMap(({ leftAgo }, i) =>
      i > 0 && leftAgo !== null ? [{ account_id: nameOf(i), at_ms: T0 - leftAgo * MIN }] : [],
    );
  });
  const next = await api.moveSession({
    config,
    store,
    tier: TIER,
    task: api.readSessionTask("claude", ["-p", "task"]),
    lease: store.getLease(opened.lease_id),
    graceCalls: 4,
  });
  return next && next.placement.account.id;
}

/** As `hungry-agents dispatch` does before it starts a session. */
async function dispatchWait(api, { store, config, paths }) {
  const { candidate } = await api.waitForAccount({
    config,
    route: () => api.routeWorkForTier(config, store, paths, { tier: TIER, emitScope: false }),
    pick: () => undefined,
    log: () => {},
  });
  return candidate && candidate.account_id;
}

// ---------------------------------------------------------------------------
// Families of worlds, by what makes an account usable

const int = (min, max) => fc.integer({ min, max });
const span = (from, length) => fc.record({ from, length });
const quiet = {
  readAgo: fc.constant(1),
  toolCalls: fc.constant(0),
  resetsEarlyAt: fc.constant(null),
  outage: fc.constant(null),
  throttled: fc.constant(null),
  signedOut: fc.constant(null),
  busyUntil: fc.constant(0),
  budget: fc.constant(null),
  leftAgo: fc.constant(null),
  addedAt: fc.constant(null),
};
const windows = (short, long) =>
  fc.record({
    "5h": fc.record({ used: short, resetsIn: int(2, 299) }),
    "7d": fc.record({ used: long, resetsIn: int(300, 7 * DAY_MIN - 1) }),
  });
const account = (parts) => fc.record({ ...quiet, windows: windows(int(0, 100), int(0, 100)), ...parts });
/** Out of weekly quota for most of the run, so that only something else can free it. */
const spentWeek = (used = int(90, 100)) =>
  fc.record({
    "5h": fc.record({ used: int(0, 80), resetsIn: int(30, 299) }),
    "7d": fc.record({ used, resetsIn: int(2 * DAY_MIN, 5 * DAY_MIN) }),
  });
const world = (account0, others = fc.constant([]), mode = fc.constant("move")) =>
  fc.record({ mode, first: account0, rest: others }).map(({ mode, first, rest }) => ({
    mode,
    // A session that moves has just left the first account; one being dispatched has left none.
    accounts: [{ ...first, leftAgo: mode === "move" ? 0 : null }, ...rest.map((a) => (mode === "move" ? a : { ...a, leftAgo: null }))],
  }));
const modes = fc.constantFrom("move", "dispatch");
const maybe = (arb) => fc.option(arb, { nil: null, freq: 2 });

const anySchedule = account({
  readAgo: int(0, 12),
  outage: maybe(span(int(0, 600), int(1, 120))),
  throttled: maybe(span(int(0, 600), int(1, 120))),
  busyUntil: fc.oneof(fc.constant(0), int(1, 400)),
  leftAgo: maybe(int(0, 14)),
});

const FAMILIES = {
  "as-reported": {
    about: "quota returns when the last reading said, with outages, throttled probes, busy accounts and holds",
    worlds: world(anySchedule, fc.array(anySchedule, { maxLength: 2 }), modes),
  },
  "provider-resets-early": {
    about: "the provider clears an account's use before the reported reset",
    worlds: world(account({ windows: spentWeek(), resetsEarlyAt: int(1, 600) })),
  },
  "estimate-too-high": {
    about: "tool calls counted since the last reading put a window over its limit, and the next reading would not",
    worlds: world(account({
        // Late enough in the week that pace allows 90%, so only the estimate is in the way.
        windows: fc.record({
          "5h": fc.record({ used: int(0, 50), resetsIn: int(30, 299) }),
          "7d": fc.record({ used: int(85, 89), resetsIn: int(20 * 60, 27 * 60) }),
        }),
        readAgo: int(0, 4),
        toolCalls: int(70, 200),
      })),
  },
  "first-reading-throttled": {
    about: "an account never read yet is throttled when first asked, and has room once it answers",
    worlds: world(
      account({
        readAgo: fc.constant(null),
        windows: windows(int(0, 50), int(0, 14)),
        throttled: span(fc.constant(0), int(1, 60)),
        toolCalls: int(300, 500),
      }),
    ),
  },
  "paid-budget-renews": {
    about: "the month ends and a spent paid budget is whole again",
    worlds: world(
      account({
        windows: spentWeek(fc.constant(100)),
        budget: fc.record({ cap: int(1, 50) }).map(({ cap }) => ({ cap, spent: cap })),
      }),
    ),
  },
  "signed-in-again": {
    about: "someone runs `hungry-agents login` for a signed-out account while another is waited for",
    worlds: world(
      account({ windows: spentWeek() }),
      fc.tuple(
        account({
          windows: windows(int(0, 50), int(0, 10)),
          readAgo: fc.constant(6),
          signedOut: span(fc.constant(0), int(1, 600)).map((s) => ({ ...s, byLogin: true })),
        }),
      ),
    ),
  },
  "account-added": {
    about: "someone adds an account while another is waited for",
    worlds: world(
      account({ windows: spentWeek() }),
      fc.tuple(account({ windows: windows(int(0, 50), int(0, 10)), readAgo: fc.constant(null), addedAt: int(1, 600) })),
    ),
  },
  "sign-in-refused-briefly": {
    about: "the only account's provider answers 401 or 403 for a while, then works again with the same sign-in",
    worlds: world(
      account({ windows: windows(int(90, 100), int(0, 10)), signedOut: span(int(0, 299), int(1, 60)) }),
      fc.constant([]),
      modes,
    ),
  },
};

async function checkFamily(ctx, name, checked) {
  const { worlds } = FAMILIES[name];
  const outcomes = {};
  let failure = null;
  let tried = 0;
  try {
    await fc.assert(
      fc.asyncProperty(worlds, async (w) => {
        tried++;
        try {
          const outcome = await runWait(ctx, w, checked);
          outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        } catch (err) {
          if (!(err instanceof Broken && checked.includes(err.property))) throw err;
          failure = { world: w, err };
          throw err;
        }
      }),
      { numRuns: Number(flags.runs), seed: Number(flags.seed) },
    );
    return { family: name, ok: true, runs: tried, outcomes };
  } catch (err) {
    // The last failure seen is the smallest: shrinking only moves on to a world that fails.
    if (!failure) throw err;
  }
  return {
    family: name,
    ok: false,
    runs: tried,
    property: failure.err.property,
    finding: failure.err.message,
    detail: failure.err.detail,
    log: failure.err.lines ?? [],
    world: failure.world,
  };
}

/**
 * Every way a hold can end between two clock reads: each read is 1ms later, and
 * the hold ends after the kth. The other account is spent for three days.
 */
async function checkHoldEdge({ api }) {
  const broken = [];
  const edges = 40;
  for (let k = 0; k < edges; k++) {
    let at = T0;
    const now = () => at++;
    const config = api.createEmptyConfig();
    const candidate = (id, more) => ({ account_id: id, cli: "claude", windows: [], ...more });
    const spent = {
      window_id: "7d",
      eligible: false,
      probe_status: "ok",
      probe_age_sec: 0,
      effective_utilization: 1,
      hard_limit: 0.9,
      resets_at_ms: T0 + 72 * HOUR,
    };
    const { paths } = api;
    config.accounts = ["claude:a0", "claude:a1"].map((id) => ({
      ...api.buildDefaultAccountSpec({ cli: "claude", name: id.slice(7), defaults: config.defaults, ...(paths ? { paths } : {}) }),
    }));
    const routing = {
      candidates: [candidate("claude:a0", { eligible: true }), candidate("claude:a1", { eligible: false, windows: [spent] })],
    };
    const heldUntil = new Map([["claude:a0", T0 + k]]);
    const { candidate: taken } = await api.waitForAccount({
      config,
      route: async () => routing,
      pick: () => undefined,
      heldUntil,
      log: () => {},
      now,
      sleep: async (ms) => void (at += ms),
    });
    if (taken && heldUntil.get(taken.account_id) > at) broken.push({ k, property: "NeverPicksHeld" });
    if (!taken || at - (T0 + k) > BOUND_MS) broken.push({ k, property: "WakesWhenFree", lateMs: at - (T0 + k), gaveUp: !taken });
  }
  return { edges, broken };
}

/** A move the agent asked for takes no other held account; its own is the stated exception. */
function checkRequestedMove({ api }) {
  const ids = [nameOf(0), nameOf(1), nameOf(2)];
  let cases = 0;
  for (let bits = 0; bits < 64; bits++) {
    const candidates = ids.map((account_id, i) => ({ account_id, cli: i === 2 ? "codex" : "claude", eligible: Boolean(bits & (1 << i)) }));
    const held = new Map(ids.map((id, i) => [id, bits & (8 << i) ? T0 + 1 : T0]));
    const taken = api.pickRequestedMove(candidates, { account_id: ids[0], cli: "claude" }, held, T0);
    cases++;
    if (taken && taken.account_id !== ids[0] && held.get(taken.account_id) > T0) return { cases, broken: { bits, taken } };
  }
  return { cases, broken: null };
}

// ---------------------------------------------------------------------------
// Replay on an unmodified dist/session.mjs

/** Gives one process a clock that jumps when it sleeps, and lets it reach only 127.0.0.1. */
const PRELOAD = `
import fs from "node:fs";
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
const plan = JSON.parse(fs.readFileSync(process.env.HA_VERIFY_PLAN, "utf8"));
delete process.env.HA_VERIFY_PLAN;
delete process.env.NODE_OPTIONS; // the harness and other children keep the real clock
const real = Date.now;
let ahead = plan.t0 - real();
Date.now = () => real() + ahead;
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init = {}) => {
  if (new URL(url).hostname !== "127.0.0.1") throw new Error("verify-waiting allows no network: " + url);
  return realFetch(url, { ...init, headers: { ...init.headers, "x-fake-now": String(Date.now()) } });
};
const write = fs.writeFileSync;
fs.writeFileSync = (file, data, ...rest) => {
  write(file, data, ...rest);
  if (String(file).endsWith(".stamp")) fs.utimesSync(file, Number(data) / 1000, Number(data) / 1000);
};
const realDelay = timers.setTimeout;
timers.setTimeout = async (ms, ...rest) => {
  if (ms < 1000) return realDelay(ms, ...rest);
  ahead += ms;
  while (plan.events[0]?.atMs <= Date.now()) {
    const event = plan.events.shift();
    if (event.kind === "add") {
      write(event.file, event.text);
      continue;
    }
    const { FsStateStore } = await import(plan.apiUrl);
    const store = new FsStateStore(plan.paths);
    if (event.kind === "login") store.forgetAuthFailure(event.id);
    else store.updateLease(event.lease, (l) => Object.assign(l, { state: "EXITED", ended_at_ms: event.atMs }));
  }
  if (Date.now() > plan.endMs) {
    process.stderr.write("[verify-waiting] still waiting at the end of the replay\\n");
    process.exit(99);
  }
};
syncBuiltinESMExports();
`;

/** The harness: its first run spends the quota, and its second finishes. */
const fakeHarness = (dir) => `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const ran = path.join(${JSON.stringify(dir)}, "ran");
if (fs.existsSync(ran)) process.exit(0);
fs.writeFileSync(ran, "");
const file = path.join(process.env.HUNGRY_AGENTS_STATE_DIR, "leases", process.env.HUNGRY_AGENTS_LEASE_ID + ".json");
const lease = JSON.parse(fs.readFileSync(file, "utf8"));
fs.writeFileSync(file, JSON.stringify({ ...lease, state: "ROLLING_OVER" }));
`;

async function replay(ctx, { family, world: w, detail }) {
  if (w.mode !== "move") w = { ...w, mode: "move" };
  const dir = join(ctx.scratch, `replay-${family}`);
  const worldId = `r${family.replaceAll("-", "")}`;
  const site = install(ctx.api, w, worldId, dir, ctx.provider.url);
  const { dirs, paths, store } = site;
  ctx.provider.worlds.set(worldId, w);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), fakeHarness(dir), { mode: 0o755 });
  const planFile = join(dir, "plan.json");
  const endMs = T0 + 8 * 24 * HOUR;
  const plan = { t0: T0, endMs, apiUrl: pathToFileURL(ctx.apiFile).href, paths, events: eventsOf(w, site) };
  writeFileSync(planFile, JSON.stringify(plan));
  const leaseOut = join(dir, "lease.txt");
  const child = spawn(process.execPath, [join(ctx.distDir, "session.mjs"), "--cli", "claude", "--", "-p", "task"], {
    cwd: dir,
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      ...dirs,
      HOME: dir,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      NODE_OPTIONS: `--disable-warning=ExperimentalWarning --import=${pathToFileURL(ctx.preload).href}`,
      HA_VERIFY_PLAN: planFile,
      HUNGRY_AGENTS_FORCE_ACCOUNT: nameOf(0),
      HUNGRY_AGENTS_TIER: TIER,
      HUNGRY_AGENTS_LEASE_OUT_FILE: leaseOut,
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const killer = setTimeout(() => child.kill("SIGKILL"), 90 * SEC);
  const status = await new Promise((done) => child.on("close", done));
  clearTimeout(killer);
  ctx.provider.worlds.delete(worldId);
  const lease = store.getLease(readFileSync(leaseOut, "utf8").trim());
  const moved = /Leased "[^"]+"[\s\S]*Leased "/.test(stderr);
  const lateMs = moved ? lease.started_at_ms - detail.freeAtMs : null;
  const confirmed = detail.gaveUp ? !moved && status === 75 : status === 99 || (moved && lateMs > BOUND_MS);
  const what = moved
    ? `moved to ${lease.account_id} at ${clockText(lease.started_at_ms)}, ${(lateMs / HOUR).toFixed(1)}h after ${nameOf(detail.index)} was usable`
    : status === 99
      ? `was still waiting after 8 days`
      : `exited ${status} without moving`;
  return {
    confirmed,
    summary: `${confirmed ? "CONFIRMED ON REAL PROCESS" : "NOT REPRODUCED"}: dist/session.mjs ${what}`,
    log: stderr.split("\n").filter((line) => /no quota available|Cannot move|no account can|^ {2}- /.test(line)).slice(0, 4),
  };
}

// ---------------------------------------------------------------------------

function describeWorld({ mode, accounts }) {
  return accounts.map((a, i) => {
    const said = [
      `5h at ${a.windows["5h"].used}% (resets ${clockText(T0 + a.windows["5h"].resetsIn * MIN)})`,
      `7d at ${a.windows["7d"].used}% (resets ${clockText(T0 + a.windows["7d"].resetsIn * MIN)})`,
      a.readAgo === null ? "never read" : `read ${a.readAgo}m ago`,
      a.toolCalls && `${a.toolCalls} tool calls since`,
      a.leftAgo !== null && `left ${a.leftAgo}m ago`,
      a.addedAt !== null && `added at ${clockText(T0 + a.addedAt * MIN)}`,
      a.busyUntil && `at max_concurrency until ${clockText(T0 + a.busyUntil * MIN)}`,
      a.resetsEarlyAt !== null && `provider clears it at ${clockText(T0 + a.resetsEarlyAt * MIN)}`,
      a.budget && `paid budget $${a.budget.spent} of $${a.budget.cap} spent, renews ${clockText(Date.parse("2027-01-01T00:00:00Z"))}`,
      ...["outage", "throttled", "signedOut"].map(
        (k) => a[k] && `${k} ${clockText(T0 + a[k].from * MIN)} to ${clockText(T0 + (a[k].from + a[k].length) * MIN)}`,
      ),
    ];
    return `${nameOf(i)} (${mode}): ${said.filter(Boolean).join(", ")}`;
  });
}

/** The family's result, and a second one if its full waits break another property. */
async function runFamily(ctx, name) {
  // Holds and looks are always watched, since breaking them would make the wake result meaningless.
  const checked = Object.keys(PROPERTIES).filter((p) => p !== "WakesWhenFree" || !flags.rule || flags.rule === p);
  const result = await checkFamily(ctx, name, checked);
  if (result.ok || result.property !== "WakesWhenFree") return [result];
  if (!flags["no-replay"]) result.replay = await replay(ctx, result);
  // That failure ended its waits early. Run them to the end for the other two.
  const rest = await checkFamily(ctx, name, checked.filter((p) => p !== "WakesWhenFree"));
  result.safety = rest.ok ? `${rest.runs} full waits kept the other properties` : rest.finding;
  return rest.ok ? [result] : [result, rest];
}

/** One process per family, since the fake clock is the whole process's. */
async function runEachFamily() {
  const names = Object.keys(FAMILIES);
  const found = new Map();
  const queue = [...names];
  const work = async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      const args = ["--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), ...process.argv.slice(2)];
      const child = spawn(process.execPath, [...args.filter((a) => a !== "--json"), "--json", "--family", name], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      let out = "";
      child.stdout.on("data", (chunk) => (out += chunk));
      const status = await new Promise((done) => child.on("close", done));
      if (status !== 0 && status !== 1) throw new Error(`The ${name} run exited ${status}`);
      const report = JSON.parse(out);
      found.set(name, report.families);
      runs += report.stats.waits;
      looksTotal += report.stats.looks;
      minGapSeen = Math.min(minGapSeen, report.stats.shortest_gap_ms ?? Infinity);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, work));
  return names.flatMap((name) => found.get(name));
}

async function main() {
  if (flags.help) return void console.log(HELP);
  if (flags.family && !(flags.family in FAMILIES)) {
    console.error(`Unknown --family "${flags.family}". One of: ${Object.keys(FAMILIES).join(", ")}`);
    process.exit(2);
  }
  const startedAt = realNow();
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ha-verify-waiting-")));
  process.on("exit", () => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(process.env, { HOME: scratch, USERPROFILE: scratch, PATH: `${bin}${delimiter}${process.env.PATH}` });
  const compiled = await compile(scratch);
  process.chdir(scratch);
  const preload = join(scratch, "preload.mjs");
  writeFileSync(preload, PRELOAD);
  const provider = await startProvider(() => fakeNow);
  const ctx = { ...compiled, scratch, provider, preload };

  const families = flags.family ? await runFamily(ctx, flags.family) : await runEachFamily();
  const holdEdge = flags.family ? { edges: 0, broken: [] } : await checkHoldEdge(ctx);
  const requested = flags.family ? { cases: 0, broken: null } : checkRequestedMove(ctx);
  provider.close();

  const report = Object.entries(PROPERTIES)
    .filter(([name]) => !flags.rule || name === flags.rule)
    .map(([name, property]) => {
      const failed = families.filter((f) => !f.ok && f.property === name);
      const edges = holdEdge.broken.filter((b) => b.property === name);
      const move = name === "NeverPicksHeld" ? requested.broken : null;
      return { name, property, ok: failed.length === 0 && edges.length === 0 && !move, failed, edges, move };
    });
  const ok = report.every((r) => r.ok);
  const stats = {
    waits: runs,
    looks: looksTotal,
    shortest_gap_ms: Number.isFinite(minGapSeen) ? minGapSeen : null,
    hold_edges: holdEdge.edges,
    requested_moves: requested.cases,
    elapsed_ms: realNow() - startedAt,
  };
  const bounds = { wake_bound_ms: BOUND_MS, horizon_hours: HORIZON_MS / HOUR, max_accounts: 3, runs: Number(flags.runs), seed: Number(flags.seed) };
  if (flags.json) console.log(JSON.stringify({ ok, bounds, stats, properties: report, families }, null, 2));
  else print(report, families, stats);
  process.exit(ok ? 0 : 1);
}

function print(report, families, stats) {
  console.log(`Waiting for quota: ${JSON.stringify(stats)}\n`);
  for (const { name, property, ok, failed, edges, move } of report) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}\n  Property: ${property}`);
    for (const f of failed) {
      console.log(`  Finding [${f.family}]: ${FAMILIES[f.family].about}`);
      for (const line of describeWorld(f.world)) console.log(`    ${line}`);
      console.log(`    => ${f.finding}`);
      for (const line of f.log.filter((l) => l.includes("no quota available")).slice(0, 2)) console.log(`    log: ${line}`);
      if (f.replay) console.log(`    Replay: ${f.replay.summary}`);
    }
    if (edges.length > 0) {
      const late = Math.max(...edges.map((e) => e.lateMs ?? 0));
      console.log(
        `  Finding [hold-ends-between-clock-reads]: with the clock 1ms later at each read, a hold ending after read ` +
          `${edges.map((e) => e.k).join(", ")} is missed, and the session takes the account ${(late / HOUR).toFixed(1)}h late (real waitForAccount)`,
      );
    }
    if (move) console.log(`  Finding [requested-move]: ${JSON.stringify(move)}`);
    console.log("");
  }
  for (const f of families) {
    console.log(`${f.ok ? "pass" : "fail"}  ${f.family} (${f.runs} runs${f.ok ? `, ${JSON.stringify(f.outcomes)}` : ""})${f.safety ? `; ${f.safety}` : ""}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
