#!/usr/bin/env node
/**
 * Checks file replacement as Windows does it (issue #89): `replaceFile` and `writeFileAtomic`
 * in src/files.ts, `underLock` in src/state/file-lock.ts, and the code that calls them.
 *
 * 1. Bundles live `src/` twice into os.tmpdir(): once with `node:fs` going through `World`,
 *    which refuses chosen calls and keeps a fake clock, and once untouched, for replays.
 * 2. Explores every refusal of every filesystem call each operation makes (and pairs of them),
 *    and every point at which a second writer can cut in while the first one retries.
 * 3. Replays each kind of violation on the untouched build, in processes of its own.
 *
 * What Windows is assumed to do is in ASSUMPTIONS, and each finding names the ones it needs.
 */
import { spawn } from "node:child_process";
import * as realFs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import * as esbuild from "esbuild";

const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } =
  realFs;

// A managed session's variables must never lead a run to live state.
for (const key of Object.keys(process.env)) {
  if (/^(HUNGRY_AGENTS|REX)_|^(CLAUDE_CONFIG_DIR|GROK_HOME|CODEX_HOME)$/.test(key)) delete process.env[key];
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

const ASSUMPTIONS = {
  rename: "Windows refuses a rename (EPERM, EACCES or EBUSY) while another process has either file open",
  read: "Windows refuses to open a file (EBUSY or EPERM) that another process, such as a virus scanner, holds without sharing",
  remove: "Windows refuses to delete a file (EPERM or EBUSY) that another process holds without sharing deletion",
  denied: "Windows answers EPERM, not EACCES, for a folder the user may not write to (libuv maps ERROR_ACCESS_DENIED so)",
  hookKill: "a harness kills a hook at the timeout we configure, and carries on without its verdict",
  none: "none: happens on any platform",
};

const RULES = {
  ReplaceCommitsOrThrows:
    "writeFileAtomic returns only with the new text in place, or throws with the old text intact and no temp file, within its deadline",
  StoreWriteNeverDropped: "a store write that returns has its change on disk, and has lost nothing that was there before",
  StoreWriteEnds: "a store write returns or throws in bounded time, whatever is refused",
  ThrowMeansUnchanged: "a store write that throws has changed nothing and says why, and one brief refusal leaves no temp file or lock",
  RetryFitsLockAndHook: "a writer stops retrying before another may take its lock, and before its hook is killed",
  SwallowedThrowKeepsState: "where a caller swallows a failed write or read, what it was for is not lost",
  SharedFilesAreReplaced: "a file other processes read is never emptied and rewritten in place",
  SharedUpdatesAreLocked: "two processes that change one file both have their change kept, and a dead one blocks nobody",
};

const HELP = `Usage: node --disable-warning=ExperimentalWarning .agents/skills/verify-quota-rollover/scripts/verify-replace.mjs [options]

Checks that a file replacement on Windows either commits or throws, and that no caller loses state.

Options:
  --rule <name>  Check one rule: ${Object.keys(RULES).join(", ")}
  --json         Print the result as JSON
  --help         Show this help

Exit codes: 0 every rule holds, 1 a rule fails, 2 bad option or src/ no longer bundles`;

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ha-verify-replace-")));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

// ---------------------------------------------------------------- live src/

const WATCHED = [
  "chmodSync", "closeSync", "copyFileSync", "existsSync", "mkdirSync", "openSync", "readdirSync",
  "readFileSync", "realpathSync", "renameSync", "rmSync", "statSync", "writeFileSync",
];

const API = `
  export { collectClaudeQuota } from "./src/collectors/claude.ts";
  export { ensureClaudeOAuthFresh, persistClaudeCredentialsBlob } from "./src/collectors/claude-oauth-refresh.ts";
  export { probeAndRecordAccounts } from "./src/collectors/index.ts";
  export { buildDefaultAccountSpec } from "./src/config/mutate.ts";
  export { createEmptyConfig, loadConfig, saveConfig } from "./src/config/schema.ts";
  export { writeFileAtomic } from "./src/files.ts";
  export { writeExplicitHandoff } from "./src/handoff/fallback.ts";
  export { renderHookError, renderHookOutcome } from "./src/hooks/adapters.ts";
  export { runManagedHookPipeline } from "./src/hooks/managed-pipeline.ts";
  export { ensureCodexHooks } from "./src/launch/codex.ts";
  export { claudeFormatHooks } from "./src/launch/harness-artifacts.ts";
  export { mergeGrokConfig } from "./src/launch/user-config.ts";
  export { SharedOAuth } from "./src/mcp/oauth.ts";
  export { addSharedServer } from "./src/mcp/registry.ts";
  export { loadSharedMcp, saveSharedMcp } from "./src/mcp/shared.ts";
  export { loadOverageLedger, recordOverageTurnUsd } from "./src/overage/ledger.ts";
  export { resolveHungryPaths, toSafeFileSlug } from "./src/paths.ts";
  export { isRotationDue } from "./src/session/rotation.ts";
  export { FsStateStore } from "./src/state/fs-store.ts";
`;

const watchedFs = {
  name: "watched-fs",
  setup(build) {
    build.onResolve({ filter: /^node:fs$/ }, ({ namespace }) =>
      namespace === "watched-fs" ? { path: "node:fs", external: true } : { path: "node:fs", namespace: "watched-fs" },
    );
    const wrap = (op) =>
      `export const ${op} = (...args) => (globalThis.__haFs ? globalThis.__haFs("${op}", args) : real.${op}(...args));`;
    build.onLoad({ filter: /.*/, namespace: "watched-fs" }, () => ({
      loader: "js",
      contents: `import * as real from "node:fs"; export * from "node:fs"; ${WATCHED.map(wrap).join("\n")}`,
    }));
  },
};

async function bundleLiveSrc() {
  const shared = {
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    absWorkingDir: REPO_ROOT,
    external: ["node:*", "node-pty"],
    logLevel: "silent",
  };
  const stdin = { loader: "ts", resolveDir: REPO_ROOT, contents: API };
  await Promise.all([
    esbuild.build({ ...shared, stdin, outfile: join(scratch, "watched.mjs"), plugins: [watchedFs] }),
    esbuild.build({ ...shared, stdin, outfile: join(scratch, "api.mjs") }),
    esbuild.build({
      ...shared,
      outdir: join(scratch, "dist"),
      outExtension: { ".js": ".mjs" },
      entryPoints: { cli: "src/cli/main.ts", session: "src/launch/session-entry.ts", hook: "src/hooks/hook-entry.ts" },
    }),
  ]);
  return import(pathToFileURL(join(scratch, "watched.mjs")).href);
}

let api;

// ---------------------------------------------------------------- the simulated machine

/** Longest an operation may take: one stale lock and one full retry, twice over. */
const TIME_LIMIT_MS = 30_000;
const refusal = (code, what) => Object.assign(new Error(`${code}: refused, ${what}`), { code });
const hung = new Error("still waiting");
const blocked = new Error("waits for a live lock");

/** What a call is about, so the same call on another run has the same name. */
function kindOf(path) {
  if (path.endsWith(".lock")) return path.endsWith(".lock.lock") ? "lock.lock" : "lock";
  return path.endsWith(".tmp") ? "temp" : "file";
}

/**
 * Runs watched code with refusals (`faults`) and a clock that moves 1 ms per filesystem
 * call and by whatever the code sleeps. A fault refuses calls `from`..`from + count` of one site, on any file or on `path`.
 */
class World {
  constructor({ faults = [], onCall, onTruncated } = {}) {
    Object.assign(this, { faults, onCall, onTruncated });
    this.sites = new Map();
    this.openLocks = new Set();
    this.trace = [];
    this.startedAt = Date.now();
    this.now = this.startedAt;
  }

  /** Has `body` run as another process at this moment. It gives up where it would have to wait. */
  cutIn(body) {
    const outer = { faults: this.faults, onCall: this.onCall, onTruncated: this.onTruncated, nested: this.nested };
    Object.assign(this, { faults: [], onCall: undefined, onTruncated: undefined, nested: true, naps: 0 });
    try {
      return { value: body() };
    } catch (err) {
      return { err };
    } finally {
      Object.assign(this, outer);
    }
  }

  call(op, args) {
    this.now += 1;
    const path = String(op === "renameSync" ? args[1] : args[0]);
    const site = `${op} ${kindOf(path)}`;
    const nth = this.nested ? -1 : (this.sites.get(site) ?? 0);
    if (!this.nested) this.sites.set(site, nth + 1);
    const answer = this.onCall?.(site, nth, path);
    if (answer) return answer.value;
    const fault = this.faults.find((f) => f.site === site && nth >= f.from && nth < f.from + f.count && (!f.path || f.path === path));
    if (fault) {
      if (nth === fault.from) this.trace.push(`+${this.now - this.startedAt} ms: ${site} #${nth + 1} refused with ${fault.code}`);
      throw (fault.error ??= refusal(fault.code, `${op} '${basename(path)}'`));
    }
    if (op === "openSync" && kindOf(path) !== "file") {
      const fd = realFs.openSync(...args);
      this.openLocks.add(fd);
      return fd;
    }
    // Its age is by the fake clock, whatever has been written to it.
    if (op === "closeSync" && this.openLocks.delete(args[0])) realFs.futimesSync(args[0], this.now / 1000, this.now / 1000);
    // writeFileSync opens with truncation and then writes, so others can see the file empty.
    const inPlace = op === "writeFileSync" && kindOf(path) === "file" && !args[2]?.flag && realFs.existsSync(path);
    if (inPlace && this.onTruncated) {
      writeFileSync(path, "");
      this.onTruncated(path);
    }
    return realFs[op](...args);
  }

  sleep(ms) {
    // A pause or two between tries is not yet waiting.
    if (this.nested && ++this.naps > 2) throw blocked;
    this.now += ms;
    if (this.elapsed > TIME_LIMIT_MS * 10) {
      console.error(`A loop in src/ swallows every error, so it never ends:\n${this.trace.join("\n")}\n${new Error("here").stack}`);
      process.exit(2);
    }
    if (this.elapsed > TIME_LIMIT_MS) throw hung;
    return "timed-out";
  }

  /** `{ value }` or `{ err }`, whichever `action` ends in. */
  run(action) {
    const leave = this.enter();
    try {
      return { value: action() };
    } catch (err) {
      return { err };
    } finally {
      leave();
    }
  }

  async runAsync(action) {
    const leave = this.enter();
    try {
      return { value: await action() };
    } catch (err) {
      return { err };
    } finally {
      leave();
    }
  }

  enter() {
    const real = { now: Date.now, wait: Atomics.wait };
    Date.now = () => this.now;
    Atomics.wait = (_cell, _at, _value, ms) => this.sleep(ms);
    globalThis.__haFs = (op, args) => this.call(op, args);
    return () => {
      Date.now = real.now;
      Atomics.wait = real.wait;
      delete globalThis.__haFs;
    };
  }

  get elapsed() {
    return this.now - this.startedAt;
  }
}

let sandboxes = 0;
/** An empty installation under the scratch folder. */
function sandbox() {
  const home = join(scratch, `s${++sandboxes}`);
  const dirs = {
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    HUNGRY_AGENTS_CONFIG_DIR: join(home, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(home, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(home, "state"),
  };
  mkdirSync(join(home, "bin"), { recursive: true });
  const paths = api.resolveHungryPaths(dirs, process.platform, home);
  const env = { ...process.env, ...dirs, HOME: home, PATH: `${join(home, "bin")}${delimiter}${process.env.PATH}` };
  return { home, paths, env, store: new api.FsStateStore(paths) };
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const textOf = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const leftovers = (dir, pattern) => (existsSync(dir) ? readdirSync(dir).filter((name) => pattern.test(name)) : []);

const ACCOUNT = "claude:a";
const LEASE = "lease-1";
const newLease = (store, more = {}) =>
  store.createLease({
    lease_id: LEASE, account_id: ACCOUNT, cli: "claude", tier: "medium", pid: process.pid,
    worktree_path: store.paths.stateDir, grace_remaining: 2, ...more,
  });
const leaseFile = (paths) => join(paths.leasesDir, `${LEASE}.json`);
const quotaFile = (paths) => join(paths.quotasDir, `${api.toSafeFileSlug(ACCOUNT)}.json`);
const ledgerFile = (paths) => join(paths.overageDir, `${api.toSafeFileSlug(ACCOUNT)}.json`);

const reading = (id, utilization) => ({
  account_id: ACCOUNT, window_id: id, probed_at_ms: Date.now(), utilization,
  resets_at_ms: Date.now() + 3_600_000, status: "ok", latency_ms: 1,
});
const spend = (paths, messageId, usd) => api.recordOverageTurnUsd({ paths, accountId: ACCOUNT, messageId, usd });

// ---------------------------------------------------------------- replays on the untouched build

/** Refuses filesystem calls of an unmodified program. Loaded with `--import`. */
const REFUSER = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rules = JSON.parse(process.env.HA_REFUSE);
const startedAt = Date.now();
const seen = rules.map(() => 0);
for (const op of new Set(rules.map((r) => r.op))) {
  const real = fs[op];
  fs[op] = (...args) => {
    const path = String(op === "renameSync" ? args[1] : args[0]);
    for (const [i, r] of rules.entries()) {
      if (r.op !== op || !new RegExp(r.path).test(path)) continue;
      if (r.content && !fs.readFileSync.real(path, "utf8").includes(r.content)) continue;
      if (Date.now() - startedAt < (r.afterMs ?? 0) || Date.now() > (r.until ?? Infinity)) continue;
      if (seen[i]++ >= (r.count ?? Infinity)) continue;
      throw Object.assign(new Error(r.code + ": refused, " + op + " '" + path + "'"), { code: r.code, syscall: op, path });
    }
    return real(...args);
  };
  fs[op].real = real;
}
fs.readFileSync.real ??= fs.readFileSync;
syncBuiltinESMExports();
`;

/** One store operation in a process of its own, on the untouched build. */
const WRITER = `
import * as api from "./api.mjs";
const { op, at } = JSON.parse(process.argv[2]);
if (at) await new Promise((r) => setTimeout(r, at - Date.now()));
const paths = api.resolveHungryPaths();
const store = new api.FsStateStore(paths);
const ops = {
  lease: () => store.updateLease("${LEASE}", (l) => { l.move_requested = true; }) !== null,
  throttle: () => store.recordAccountRateLimit("${ACCOUNT}").consecutive_429s,
  spend: () => api.recordOverageTurnUsd({ paths, accountId: "${ACCOUNT}", messageId: "m2", usd: 1 }).attributed_usd,
  // Against a token server that takes each refresh token once.
  probe: async () => {
    let good = "refresh-old";
    globalThis.fetch = async (url, request) => {
      if (!String(url).includes("oauth/token")) return new Response("{}", { status: 401 });
      if (JSON.parse(request.body).refresh_token !== good) return new Response("{}", { status: 400 });
      good = "refresh-new";
      return Response.json({ access_token: "sk-ant-new", refresh_token: good, expires_in: 3600 });
    };
    const account = api.buildDefaultAccountSpec({ cli: "claude", name: "a", defaults: api.createEmptyConfig().defaults, paths });
    account.env = { ...account.env, CLAUDE_CONFIG_DIR: process.env.HOME + "/claude-profile" };
    return (await api.collectClaudeQuota(account)).status;
  },
  refresh: () => new api.SharedOAuth("https://mcp.example.test", paths.stateDir + "/mcp-auth").refreshIfExpiring(),
};
try {
  console.log(JSON.stringify({ returned: (await ops[op]()) ?? null }));
} catch (err) {
  console.log(JSON.stringify({ threw: err.code ?? err.message }));
}
`;

/** Runs a program to its end, or to `timeout`, with every variable of its own sandbox. */
function runProgram(argv, { env, refuse, input = "", timeout = 30_000 }) {
  const preload = refuse ? ["--import", pathToFileURL(join(scratch, "refuser.mjs")).href] : [];
  const file = argv[0].endsWith(".mjs") ? process.execPath : argv[0];
  const args = file === process.execPath ? ["--disable-warning=ExperimentalWarning", ...preload, ...argv] : argv.slice(1);
  return new Promise((done, fail) => {
    const startedAt = Date.now();
    const child = spawn(file, args, { env: { ...env, HA_REFUSE: JSON.stringify(refuse ?? []) }, cwd: env.HOME, timeout });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", fail);
    child.on("exit", (code, signal) => setTimeout(() => done({ code, signal, stdout, stderr, ms: Date.now() - startedAt }), 20));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function runWriter(op, options, at) {
  const out = await runProgram([join(scratch, "writer.mjs"), JSON.stringify({ op, at })], options);
  if (!out.stdout && !out.signal) throw new Error(`The replay's writer crashed: ${out.stderr}`);
  return out.stdout ? JSON.parse(out.stdout) : { killed: out.signal, ms: out.ms };
}

const say = (value) => JSON.stringify(value);
/** What a replay showed. `confirmed` is only how it is labelled: every violation fails the run. */
const replayed = (confirmed, how) => ({ confirmed, how });

// ---------------------------------------------------------------- rule 1: replaceFile alone

const RENAME_CODES = ["EPERM", "EACCES", "EBUSY"];

function checkReplace() {
  const violations = [];
  let checked = 0;
  const dir = join(scratch, "replace");
  mkdirSync(dir);
  const file = join(dir, "state.json");
  const attempt = (faults, more = {}) => {
    checked++;
    for (const name of readdirSync(dir)) rmSync(join(dir, name));
    writeFileSync(file, "old");
    const world = new World({ faults });
    const { err } = world.run(() => api.writeFileAtomic(file, "new"));
    const want = more.throws === undefined ? undefined : more.throws ? "old" : "new";
    const text = readFileSync(file, "utf8");
    const problems = [
      text !== (err ? "old" : "new") && `${err ? "threw" : "returned"} with "${text}" in the file`,
      want && want !== text && `expected "${want}"`,
      readdirSync(dir).length !== 1 && `left ${leftovers(dir, /\.tmp$/)}`,
      world.elapsed > (more.within ?? 5_100) && `took ${world.elapsed} ms`,
      world.elapsed < (more.atLeast ?? 0) && `gave up after ${world.elapsed} ms`,
    ].filter(Boolean);
    if (problems.length) violations.push({ detail: `writeFileAtomic ${problems.join(", ")}`, trace: world.trace, assumption: "rename" });
    return world.sites.get("renameSync file");
  };
  const refuse = (code, count, from = 0, site = "renameSync file") => ({ site, code, from, count });
  // A reader that never lets go gives the number of tries the deadline allows; every shorter hold must commit,
  // whichever code it is refused with.
  const tries = Math.max(...RENAME_CODES.map((code) => attempt([refuse(code, Infinity)], { throws: true, atLeast: 1_000 })));
  for (const code of RENAME_CODES) {
    for (let held = 0; held < tries; held++) attempt([refuse(code, held)], { throws: false });
  }
  for (const code of ["ENOSPC", "ENOENT", "EXDEV", "EIO"]) {
    attempt([refuse(code, Infinity)], { throws: true, within: 50 });
    attempt([refuse(code, Infinity, 0, "writeFileSync temp")], { throws: true, within: 50 });
  }
  return { checked, violations };
}

// ---------------------------------------------------------------- rules 2-4: every refusal of every call

/** Each changes one thing in a file that already holds another. */
const STORE_WRITES = {
  "updateLease (move_requested)": {
    file: leaseFile,
    setup: ({ store }) => {
      newLease(store);
      store.updateLease(LEASE, (l) => l.billed_message_ids.push("kept"));
    },
    run: ({ store }) => store.updateLease(LEASE, (l) => (l.move_requested = true)),
    changed: (l) => l.move_requested === true,
    kept: (l) => l.billed_message_ids.includes("kept"),
    replay: "lease",
  },
  "recordAccountRateLimit": {
    file: quotaFile,
    setup: ({ store }) => {
      store.recordHarnessQuotaExhaustion({ account_id: ACCOUNT, window_ids: ["7d"], fallback_hold_ms: 3_600_000 });
    },
    run: ({ store }) => store.recordAccountRateLimit(ACCOUNT),
    changed: (q) => q.rate_limit?.consecutive_429s === 1,
    kept: (q) => q.quota_exhausted_until_ms > 0 && q.windows["7d"]?.utilization === 1,
    replay: "throttle",
  },
  "recordOverageTurnUsd": {
    file: ledgerFile,
    setup: ({ paths }) => spend(paths, "m1", 24),
    run: ({ paths }) => spend(paths, "m2", 1),
    changed: (l) => l.billed_message_ids.includes("m2"),
    kept: (l) => l.attributed_usd >= 24,
    replay: "spend",
  },
  "updateLease behind a dead process's lock": {
    file: leaseFile,
    setup: ({ store, paths }) => {
      newLease(store);
      writeFileSync(`${leaseFile(paths)}.lock`, "");
      utimesSync(`${leaseFile(paths)}.lock`, 0, 0);
    },
    run: ({ store }) => store.updateLease(LEASE, (l) => (l.move_requested = true)),
    changed: (l) => l.move_requested === true,
    kept: (l) => l.account_id === ACCOUNT,
  },
};

const REFUSED = {
  renameSync: { codes: RENAME_CODES, assumption: "rename" },
  readFileSync: { codes: ["EPERM", "EBUSY"], assumption: "read" },
  writeFileSync: { codes: ["EPERM", "EBUSY"], assumption: "read" },
  openSync: { codes: ["EPERM"], assumption: "denied" },
  statSync: { codes: ["EPERM"], assumption: "read" },
  rmSync: { codes: ["EPERM", "EBUSY"], assumption: "remove" },
};

/**
 * Judges one finished store write by what is on disk. Null when nothing is wrong.
 * A file that can never be deleted has to stay, so only a refusal that passes counts against the writer.
 */
function judgeStoreWrite({ write, box, before, faults, world }, { err, value }) {
  const file = write.file(box.paths);
  if (err === hung) return ["StoreWriteEnds", "never returns or throws"];
  if (!err) {
    const now = readJson(file);
    if (!write.changed(now)) return ["StoreWriteNeverDropped", `returned ${say(value ?? null)} without writing its change`];
    if (!write.kept(now)) return ["StoreWriteNeverDropped", "returned after replacing the file with a blank one: what it held is gone"];
  } else if (textOf(file) !== before) return ["ThrowMeansUnchanged", "threw after committing its change"];
  const [first, cleanup] = [faults[0], faults.findLast((f) => f.site.startsWith("rmSync"))];
  const writeFailed = faults.length === 2 && world.sites.has(first.site);
  if (err && cleanup && writeFailed && err.code !== first.code) {
    return ["ThrowMeansUnchanged", "threw the cleanup's error in place of the write's"];
  }
  if (cleanup?.count !== 1) return null;
  const left = leftovers(dirname(file), /\.(tmp|lock)$/).map((name) => name.replace(/.*\./, "."));
  return left.length ? ["ThrowMeansUnchanged", `left its ${left} file behind`] : null;
}

/** Runs one store write under `faults`, in a sandbox of its own. */
function tryStoreWrite(write, faults) {
  const box = sandbox();
  write.setup(box);
  const before = textOf(write.file(box.paths));
  const world = new World({ faults });
  const outcome = world.run(() => write.run(box));
  const verdict = judgeStoreWrite({ write, box, before, faults, world }, outcome);
  rmSync(box.home, { recursive: true, force: true });
  return { world, verdict };
}

/** Every single refusal, once and for good, and each beside a rename that is refused for good. */
function refusalsOf(write) {
  const { world } = tryStoreWrite(write, []);
  const singles = [];
  for (const [site, calls] of world.sites) {
    const { codes = [] } = REFUSED[site.split(" ")[0]] ?? {};
    for (const code of codes) {
      for (let from = 0; from < calls; from++) for (const count of [1, Infinity]) singles.push({ site, code, from, count });
    }
  }
  // Cleaning up the temp file only happens once a rename has failed.
  for (const code of REFUSED.rmSync.codes) {
    for (const count of [1, Infinity]) singles.push({ site: "rmSync temp", code, from: 0, count });
  }
  const pairs = RENAME_CODES.flatMap((code) =>
    singles.filter((f) => !f.site.startsWith("renameSync")).map((f) => [{ site: "renameSync file", code, from: 0, count: Infinity }, f]),
  );
  return [...singles.map((f) => [f]), ...pairs];
}

/** The store writes under every refusal, with the shortest trace for each kind of violation. */
function exploreStoreWrites() {
  const found = new Map();
  let checked = 0;
  for (const [name, write] of Object.entries(STORE_WRITES)) {
    for (const faults of refusalsOf(write)) {
      checked++;
      const { world, verdict } = tryStoreWrite(write, faults);
      if (!verdict) continue;
      const [rule, detail] = verdict;
      // The fewest refusals that show it come first, so a pair never hides a single one.
      const cause = faults.at(-1);
      const key = `${rule}|${detail}|${cause.site}`;
      const known = found.get(key) ?? { rule, detail, cause, trace: world.trace, writes: new Set(), cases: 0 };
      known.writes.add(name);
      known.cases++;
      found.set(key, known);
    }
  }
  return { checked, found: [...found.values()] };
}

const LOCKED_WRITES = [["lease", leaseFile], ["throttle", quotaFile], ["spend", ledgerFile]];

/** Replays a refused read on each store write that has one. */
async function replayRefusedRead() {
  const shown = [];
  for (const [op, file] of LOCKED_WRITES) {
    const write = Object.values(STORE_WRITES).find((w) => w.replay === op);
    const box = sandbox();
    write.setup(box);
    const said = await runWriter(op, { env: box.env, refuse: [{ op: "readFileSync", path: `${basename(file(box.paths))}$`, code: "EBUSY", count: 1 }] });
    const now = readJson(file(box.paths));
    const lost = !write.changed(now) || !write.kept(now);
    shown.push([lost && "returned" in said, `${op}: ${say(said)}, ${!write.changed(now) ? "change dropped" : write.kept(now) ? "intact" : "earlier contents wiped"}`]);
  }
  return replayed(shown.every(([ok]) => ok), `3 processes, one EBUSY on the first read of each: ${shown.map(([, s]) => s).join("; ")}`);
}

async function replayReleaseRefused() {
  const box = sandbox();
  STORE_WRITES.recordOverageTurnUsd.setup(box);
  const said = await runWriter("spend", { env: box.env, refuse: [{ op: "rmSync", path: "\\.lock$", code: "EPERM", count: 1 }] });
  const { attributed_usd: usd } = readJson(ledgerFile(box.paths));
  const lock = existsSync(`${ledgerFile(box.paths)}.lock`);
  return replayed(said.threw === "EPERM" && usd === 25 && lock, `writer process said ${say(said)}, yet the ledger went from $24 to $${usd}; lock left behind: ${lock}`);
}

async function replayTempLeft() {
  const box = sandbox();
  STORE_WRITES.recordOverageTurnUsd.setup(box);
  const said = await runWriter("spend", {
    env: box.env,
    refuse: [{ op: "renameSync", path: "\\.json$", code: "EBUSY" }, { op: "rmSync", path: "\\.tmp$", code: "EPERM", count: 1 }],
  });
  const temp = leftovers(box.paths.overageDir, /\.tmp$/);
  return replayed(temp.length === 1, `writer process said ${say(said)} (the cleanup's code, not the rename's EBUSY) and left ${temp.length} temp file`);
}

/** The state folder made read-only by a sandbox, which macOS answers with a real EPERM. */
async function replayLockDenied() {
  const box = sandbox();
  STORE_WRITES["updateLease (move_requested)"].setup(box);
  const argv = [join(scratch, "writer.mjs"), say({ op: "lease" })];
  const timeout = 12_000;
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    const profile = `(version 1)(allow default)(deny file-write* (subpath ${say(box.paths.stateDir)}))`;
    const out = await runProgram(["/usr/bin/sandbox-exec", "-p", profile, process.execPath, ...argv], { env: box.env, timeout });
    return replayed(out.signal !== null, `no injection: under a macOS sandbox that denies writes to the state folder, the process was still spinning when killed after ${out.ms} ms (output ${say(out.stdout)})`);
  }
  const out = await runProgram(argv, { env: box.env, timeout, refuse: [{ op: "openSync", path: "\\.lock$", code: "EPERM" }] });
  return replayed(out.signal !== null, `process still spinning when killed after ${out.ms} ms`);
}

async function storeRule(rule, replays) {
  const { checked, found } = exploreStoreWrites();
  const violations = [];
  for (const { detail, cause, trace, writes, cases } of found.filter((f) => f.rule === rule)) {
    const replay = replays[cause.site]?.find(([about]) => about.test(detail))?.[1];
    violations.push({
      detail: `${detail}, when ${cause.site} is refused [${[...writes].join("; ")}] (${cases} cases)`,
      trace,
      assumption: REFUSED[cause.site.split(" ")[0]].assumption,
      replay: await replay?.(),
    });
  }
  return { checked, violations };
}

// ---------------------------------------------------------------- rule 5: the retry against the lock and the hook

/** Two of the same write, distinguishable afterwards. */
const RACES = {
  recordAccountRateLimit: {
    setup: ({ store }) => store.recordAccountQuotes(ACCOUNT, [reading("5h", 0.4)]),
    file: quotaFile,
    first: ({ store }) => store.recordAccountRateLimit(ACCOUNT),
    second: ({ store }) => store.recordAccountRateLimit(ACCOUNT),
    both: (q) => q.rate_limit.consecutive_429s === 2,
  },
  updateLease: {
    setup: ({ store }) => newLease(store),
    file: leaseFile,
    first: ({ store }) => store.updateLease(LEASE, (l) => (l.move_requested = true)),
    second: ({ store }) => store.updateLease(LEASE, (l) => l.billed_message_ids.push("m1")),
    both: (l) => l.move_requested === true && l.billed_message_ids.includes("m1"),
  },
  recordOverageTurnUsd: {
    setup: ({ paths }) => spend(paths, "m0", 1),
    file: ledgerFile,
    first: ({ paths }) => spend(paths, "m1", 1),
    second: ({ paths }) => spend(paths, "m2", 1),
    both: (l) => l.attributed_usd === 3,
  },
};

/** The second writer cuts in at try `at` of the first one's rename, as the reader lets go. */
function raceAt(race, box, at) {
  const file = race.file(box.paths);
  box.before ??= readFileSync(file, "utf8");
  writeFileSync(file, box.before);
  let second;
  const held = refusal("EPERM", "a reader holds the file");
  const world = new World({
    onCall(site, nth) {
      if (site !== "renameSync file") return undefined;
      if (nth < at) throw held;
      if (nth === at) second = { ...world.cutIn(() => race.second(box)), atMs: world.elapsed };
      return undefined;
    },
  });
  const first = world.run(() => race.first(box));
  const lost = !first.err && second && !second.err && !race.both(readJson(file));
  const tries = world.sites.get("renameSync file");
  const left = leftovers(dirname(file), /\.(lock|tmp)$/);
  if (left.length) throw new Error(`One race would spoil the next: it left ${left}`);
  return { lost, tries, atMs: second?.atMs };
}

/**
 * On a real clock: A retries past its lock's age, B takes the lock over, A gives up and
 * removes B's lock, C walks in.
 */
async function raceForLock() {
  const box = sandbox();
  spend(box.paths, "m1", 1);
  box.store.recordAccountQuotes(ACCOUNT, [reading("5h", 0.4)]);
  const start = Date.now() + 700;
  const refuse = [{ op: "renameSync", path: "\\.json$", code: "EPERM", until: start + 6_500 }];
  const said = await Promise.all([
    runWriter("throttle", { env: box.env, refuse }, start),
    runWriter("throttle", { env: box.env, refuse }, start + 300),
    runWriter("throttle", { env: box.env, refuse }, start + 300),
  ]);
  const returned = said.filter((s) => "returned" in s).length;
  const kept = readJson(quotaFile(box.paths)).rate_limit?.consecutive_429s ?? 0;
  return { lost: returned > kept, said, returned, kept };
}

/** Four races side by side, as each is up to real timing. */
async function replayTakenLock() {
  const races = await Promise.all([1, 2, 3, 4].map(raceForLock));
  const lost = races.filter((race) => race.lost);
  const { said, returned, kept } = lost[0] ?? races[0];
  return replayed(
    lost.length > 0,
    `3 writer processes, real clock, target held 6.5 s: a write was lost in ${lost.length} of ${races.length} runs. They said ${say(said)}; ${returned} returned but ${kept} of their writes are on disk`,
  );
}

async function replayKilledHook(timeoutMs) {
  const box = sandbox();
  hookSetup(box);
  const out = await runProgram([join(scratch, "dist/hook.mjs"), "--harness", "claude", "--event", "PreToolUse"], {
    env: { ...box.env, HUNGRY_AGENTS_LEASE_ID: LEASE },
    refuse: [{ op: "renameSync", path: `${LEASE}\\.json$`, code: "EPERM" }],
    input: say({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }),
    timeout: timeoutMs,
  });
  const left = leftovers(box.paths.leasesDir, /\.(tmp|lock)$/).map((name) => name.replace(/.*\./, "."));
  return replayed(
    out.signal !== null && out.code !== 2 && left.length === 2,
    `real hook.mjs killed at ${timeoutMs} ms: exit ${out.code}, signal ${out.signal}, no verdict printed (${say(out.stdout + out.stderr)}), left ${left.sort()}`,
  );
}

async function checkRetryFits() {
  const violations = [];
  let checked = 0;
  for (const [name, race] of Object.entries(RACES)) {
    const box = sandbox();
    race.setup(box);
    const { tries } = raceAt(race, box, Infinity);
    const lost = [];
    for (let at = 0; at < tries; at++) {
      checked++;
      const outcome = raceAt(race, box, at);
      if (outcome.lost) lost.push({ at, atMs: outcome.atMs });
    }
    if (!lost.length) continue;
    violations.push({
      detail: `${name}: both writers returned, one change is gone (${lost.length} of ${tries} retry points)`,
      trace: [
        "+0 ms: writer 1 takes the lock, reads the file, and its rename is refused",
        `+${lost[0].atMs} ms, try #${lost[0].at + 1}: the lock counts as left behind, so writer 2 removes it and takes its own`,
        "the reader lets go: writer 2 renames its version into place and returns",
        "writer 1's next try succeeds and puts its older copy, plus its own change, on top",
      ],
      assumption: "rename",
      replay: name === "recordAccountRateLimit" ? await replayTakenLock() : undefined,
    });
  }
  const timeouts = Object.fromEntries(
    ["claude", "codex", "grok"].map((h) => [h, api.claudeFormatHooks({ file: "run.mjs" }, h).PreToolUse[0].hooks[0].timeout * 1000]),
  );
  for (const [harness, timeoutMs] of Object.entries(timeouts)) {
    cleanHook(harness, "PreToolUse");
    checked++;
    const box = sandbox();
    hookSetup(box);
    const world = new World({ faults: [{ site: "renameSync file", code: "EPERM", from: 0, count: Infinity }] });
    world.run(() => runHook(box, harness, "PreToolUse"));
    if (world.elapsed >= timeoutMs) {
      violations.push({
        detail: `${harness} PreToolUse: the hook gives up after ${world.elapsed} ms, but is killed at ${timeoutMs} ms, so it neither writes nor denies the tool`,
        trace: world.trace,
        assumption: "hookKill",
        replay: harness === "claude" ? await replayKilledHook(timeoutMs) : undefined,
      });
    }

    // The process that held the lock was killed just now, so the hook has to wait until it counts as left behind.
    checked++;
    const locked = sandbox();
    hookSetup(locked);
    const waiting = new World();
    writeFileSync(`${leaseFile(locked.paths)}.lock`, "");
    const { err } = waiting.run(() => answerHook(locked, harness, "PreToolUse"));
    if (!err && waiting.elapsed < timeoutMs) continue;
    violations.push({
      detail: `${harness} PreToolUse: behind a lock that a dead process has just left, the hook ${err ? `fails (${err.message})` : "answers"} after ${waiting.elapsed} ms, and is killed at ${timeoutMs} ms`,
      trace: ["a process is killed while it holds the lease's lock", "the hook waits for the lock to be old enough to clear"],
      assumption: "hookKill",
    });
  }
  return { checked, violations };
}

// ---------------------------------------------------------------- rule 6: callers that swallow

const PENDING = "PENDING-NOTICE";

/** A session past the drain mark, with a notice waiting for it. */
function hookSetup(box, utilization = 0.87) {
  const config = api.createEmptyConfig();
  const account = api.buildDefaultAccountSpec({ cli: "claude", name: "a", defaults: config.defaults, paths: box.paths });
  config.accounts.push(account);
  api.saveConfig(config, box.paths);
  box.config = config;
  box.store.recordAccountQuotes(ACCOUNT, account.windows.map((w) => reading(w.id, utilization)));
  newLease(box.store);
  box.store.updateLease(LEASE, (l) => (l.pending_notice = PENDING));
}

/** The reply to an event that nothing goes wrong in. */
function answerHook({ config, store, paths }, harness, event, more = {}) {
  const input = { event, toolName: event.endsWith("ToolUse") ? "Read" : undefined, ...more };
  const verdict = api.runManagedHookPipeline({ leaseId: LEASE, input, config, store, paths, harness });
  return api.renderHookOutcome(harness, input, verdict).stdout;
}

/** A hook with nothing refused, which every other run is compared with. It has to work, or they show nothing. */
function cleanHook(harness, event) {
  const box = sandbox();
  hookSetup(box);
  const world = new World();
  const { err, value: told } = world.run(() => answerHook(box, harness, event));
  const missing = Object.keys(NOTES).filter((what) => !NOTES[what].test(told ?? ""));
  const writes = world.sites.get("renameSync file") ?? 0;
  if (err || missing.length || !writes) {
    throw new Error(`The hook replay no longer works: ${harness} ${event} said ${say(told ?? null)} after ${writes} writes`, { cause: err });
  }
  return writes;
}

/** What hook-entry.ts does with an event: a verdict, or on any throw the error reply. */
function runHook(box, harness, event, more) {
  try {
    return answerHook(box, harness, event, more);
  } catch (err) {
    if (err === hung) throw err;
    return api.renderHookError(harness, event, err).stdout;
  }
}

const NOTES = { "the quota warning": /DRAINING|85%|87%|handoff/i, "the pending notice": new RegExp(PENDING) };
const HOOKS = [
  ["claude", "SessionStart"], ["claude", "PreToolUse"], ["claude", "PostToolUse"],
  ["codex", "SessionStart"], ["codex", "PreToolUse"], ["codex", "PostToolUse"],
  ["grok", "SessionStart"], ["grok", "PreToolUse"], ["grok", "PostToolUse"],
  ["agy", "SessionStart"], ["agy", "PreInvocation"],
  ["opencode", "SessionStart"], ["opencode", "PreInvocation"], ["opencode", "PreToolUse"], ["opencode", "PostToolUse"],
];

/** Refuses each of a hook's writes in turn, then runs the same event again with nothing refused. */
function lostNotes(harness, event) {
  const writes = cleanHook(harness, event);
  const lost = [];
  for (let nth = 0; nth < writes; nth++) {
    const box = sandbox();
    hookSetup(box);
    const refused = new World({ faults: [{ site: "renameSync file", code: "EPERM", from: nth, count: Infinity }] });
    const said = [refused.run(() => runHook(box, harness, event)).value];
    for (let again = 0; again < 2; again++) said.push(new World().run(() => runHook(box, harness, event)).value);
    for (const [what, pattern] of Object.entries(NOTES)) {
      if (!pattern.test(said.join("\n"))) lost.push({ harness, event, what, nth, of: writes, trace: refused.trace });
    }
  }
  return { checked: writes, lost };
}

const OVER_QUOTA = { failureError: "rate_limit", failureMessage: "You've hit your usage limit" };

async function replayLostStop() {
  const run = async (refuse) => {
    const box = sandbox();
    hookSetup(box, 0.4);
    const out = await runProgram([join(scratch, "dist/hook.mjs"), "--harness", "claude", "--event", "StopFailure"], {
      env: { ...box.env, HUNGRY_AGENTS_LEASE_ID: LEASE },
      refuse,
      input: say({ hook_event_name: "StopFailure", error: "rate_limit", error_details: "You've hit your usage limit" }),
    });
    const lease = box.store.getLease(LEASE);
    return { exit: out.code, state: lease.state, ended: Boolean(lease.turn_ended_at_ms), stderr: out.stderr.trim().slice(0, 90) };
  };
  const [control, refused] = [await run(), await run([{ op: "renameSync", path: "claude__a\\.json$", code: "EPERM" }])];
  return replayed(control.state === "ROLLING_OVER" && refused.state === "ACTIVE", `real hook.mjs: untroubled ${say(control)}; quota file held ${say(refused)}`);
}

async function replayLostNote() {
  const box = sandbox();
  hookSetup(box);
  const hook = (refuse) =>
    runProgram([join(scratch, "dist/hook.mjs"), "--harness", "agy", "--event", "PreInvocation"], {
      env: { ...box.env, HUNGRY_AGENTS_LEASE_ID: LEASE }, refuse, input: "{}",
    });
  // The hook's writes before the notice is marked go through; the one after it does not.
  const held = await hook([{ op: "renameSync", path: `${LEASE}\\.json$`, code: "EPERM", content: '"notified_state"' }]);
  const next = await hook();
  const { notified_state: marked } = box.store.getLease(LEASE);
  const told = NOTES["the quota warning"].test(held.stdout + next.stdout.replace(PENDING, ""));
  return replayed(marked === "DRAINING" && !told, `real hook.mjs twice: first ${say(held.stdout.trim())} (${held.stderr.trim().slice(0, 60)}), then ${say(next.stdout.trim())}; the lease says notified_state=${marked}`);
}

/** Has macOS's `security` find nothing, so credentials are the ones on disk, as on Windows. */
function withoutKeychain(box) {
  writeFileSync(join(box.home, "bin", "security"), "#!/bin/sh\nexit 44\n", { mode: 0o755 });
}

/** Probes an account whose token is about to expire, and says which refresh token is stored afterwards. */
async function refreshStored(refuse) {
  const box = sandbox();
  withoutKeychain(box);
  const profile = join(box.home, "claude-profile");
  const blob = { claudeAiOauth: { accessToken: "sk-ant-old", refreshToken: "refresh-old", expiresAt: Date.now() + 1_000 } };
  api.persistClaudeCredentialsBlob(profile, blob, "file");
  await runWriter("probe", { env: box.env, refuse });
  return readJson(join(profile, ".credentials.json")).claudeAiOauth.refreshToken;
}

/** The refresh token the server just retired is still the stored one. */
async function checkLostCredentials() {
  const refuse = ["writeFileSync", "renameSync"].map((op) => ({ op, path: "\\.credentials\\.json$", code: "EBUSY", count: 1 }));
  const [control, refused] = await Promise.all([refreshStored(), refreshStored(refuse)]);
  if (control !== "refresh-new") throw new Error(`The credentials replay no longer works: ${control}`);
  if (refused === "refresh-new") return [];
  return [{
    detail: "collectClaudeQuota swallows a refused write of .credentials.json after the server has retired the old refresh token, so the account is signed out",
    trace: ["requestNewToken spends the stored refresh token and gets a new one", "the write of .credentials.json is refused with EBUSY, once; nothing tries again", "collectClaudeQuota's `refresh` catches it: the new refresh token existed only in memory"],
    assumption: "read",
    replay: replayed(true, `real process, stubbed token server: untroubled it stores "${control}"; after one EBUSY "${refused}" is still stored, which is spent`),
  }];
}

/** A harness that spends its quota, or just sits there. */
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
fs.appendFileSync(path.join(process.env.HOME, "harness.pid"), process.pid + "\\n");
if (process.env.HA_FAKE === "sit") return setTimeout(() => {}, 20000);
const file = path.join(process.env.HUNGRY_AGENTS_STATE_DIR, "leases", process.env.HUNGRY_AGENTS_LEASE_ID + ".json");
const lease = JSON.parse(fs.readFileSync(file, "utf8"));
fs.writeFileSync(file, JSON.stringify({ ...lease, state: "WRAPPING_UP", turn_ended_at_ms: Date.now() }));
`;

async function runSession(refuse, fake, more = {}) {
  const box = sandbox();
  hookSetup(box, 0.1);
  withoutKeychain(box);
  writeFileSync(join(box.home, "bin", "claude"), FAKE_CLAUDE, { mode: 0o755 });
  const env = {
    ...box.env, HA_FAKE: fake, HUNGRY_AGENTS_DIST: join(scratch, "dist"), HUNGRY_AGENTS_MAX_ROLLOVERS: "0",
    HUNGRY_AGENTS_QUIET: "1", HUNGRY_AGENTS_FORCE_ACCOUNT: ACCOUNT, HUNGRY_AGENTS_SKIP_PRICING_REFRESH: "1", HUNGRY_AGENTS_REX_BIN: join(box.home, "no-rex"), ...more,
  };
  const out = await runProgram([join(scratch, "dist/session.mjs"), "--cli", "claude", "--", "-p", "do the task"], { env, refuse, timeout: 25_000 });
  const pid = Number(textOf(join(box.home, "harness.pid"))?.trim());
  let orphan = false;
  try {
    if (pid) orphan = process.kill(pid, 0);
    if (orphan) process.kill(pid, "SIGKILL");
  } catch {
    // it had ended
  }
  const lease = box.store.listAllLeases().find((l) => l.lease_id !== LEASE);
  return { exit: out.code, state: lease?.state, orphan, ran: Boolean(pid), stderr: out.stderr.trim() };
}

/** One refused read of the lease as the harness exits, and the session takes itself for finished. */
async function checkSessionRead() {
  const control = await runSession(undefined, "spend");
  const refused = await runSession([{ op: "readFileSync", path: "leases.*\\.json$", code: "EBUSY", content: "WRAPPING_UP", count: 1 }], "spend");
  if (!control.ran || control.exit !== 75) throw new Error(`The session replay no longer works: ${say(control)}`);
  if (refused.exit === 75) return [];
  return [{
    detail: "a session whose quota is spent exits as finished instead of moving, when one read of its lease is refused as the harness exits",
    trace: ["the harness exits with the lease in WRAPPING_UP", "store.getLease swallows EBUSY and answers null", "session-entry.ts falls back to the lease as it was at launch (ACTIVE), so hasMoreToDo says no and the session records EXITED with code 0"],
    assumption: "read",
    replay: replayed(refused.exit === 0, `real session.mjs: readable lease exits ${control.exit} (move on); one EBUSY exits ${refused.exit}, lease left ${refused.state}`),
  }];
}

/** Recording a window's name is cosmetic, but it throws inside a timer. */
async function checkSessionTimer() {
  const ended = await runSession([{ op: "renameSync", path: "leases.*\\.json$", code: "EPERM", afterMs: 2_500 }], "sit", {
    REX_BLOCK: "block:none", HUNGRY_AGENTS_SESSION_NAME: "named",
  });
  if (!ended.ran) throw new Error(`The session replay no longer works: ${say(ended)}`);
  if (!ended.orphan) return [];
  return [{
    detail: "a refused write of the window's name throws in session-entry.ts's `naming` timer, which ends the session process and leaves its harness running without one",
    trace: ["+3 s: syncWindowName calls store.updateLease", "+8 s: replaceFile gives up and throws; nothing catches it in a timer"],
    assumption: "rename",
    replay: replayed(true, `real session.mjs exits ${ended.exit} while its harness is still alive; stderr: ${say(ended.stderr.match(/EPERM[^\n]*/)?.[0]?.slice(0, 60))}`),
  }];
}

async function checkSwallowed() {
  let checked = 5;
  const violations = [];
  const lost = [];
  for (const [harness, event] of HOOKS) {
    const seen = lostNotes(harness, event);
    checked += seen.checked;
    lost.push(...seen.lost);
  }
  for (const what of Object.keys(NOTES)) {
    const cases = lost.filter((l) => l.what === what);
    if (!cases.length) continue;
    violations.push({
      detail: `${what} is never delivered after a refused write: ${cases.map((l) => `${l.harness} ${l.event} (write ${l.nth + 1} of ${l.of})`).join(", ")}`,
      trace: [...cases[0].trace, "hook-entry.ts swallows the throw; what an earlier write marked as told stays marked"],
      assumption: "rename",
      replay: what === "the quota warning" ? await replayLostNote() : undefined,
    });
  }

  // The turn's last event: nothing runs after it to try again.
  const box = sandbox();
  hookSetup(box, 0.4);
  const held = { site: "renameSync file", path: quotaFile(box.paths), code: "EPERM", from: 0, count: Infinity };
  const world = new World({ faults: [held] });
  world.run(() => runHook(box, "claude", "StopFailure", OVER_QUOTA));
  if (!api.isRotationDue(box.store.getLease(LEASE), Date.now() + 86_400_000, box.store.handoffFilePath(LEASE))) {
    violations.push({
      detail: "a StopFailure that says the quota is spent is lost when the quota file is held: the lease stays ACTIVE, so the session is never moved and waits at its prompt",
      trace: [...world.trace, "recordHarnessQuotaExhaustion throws before `settle`, hook-entry.ts swallows it, and no event follows a failed turn"],
      assumption: "rename",
      replay: await replayLostStop(),
    });
  }
  const unmoved = sandbox();
  hookSetup(unmoved, 0.4);
  const leaseHeld = new World({ faults: [{ ...held, path: leaseFile(unmoved.paths) }] });
  leaseHeld.run(() => runHook(unmoved, "claude", "StopFailure", OVER_QUOTA));
  if (!(readJson(quotaFile(unmoved.paths)).quota_exhausted_until_ms > Date.now())) {
    violations.push({
      detail: "a StopFailure that says the quota is spent is not recorded for the account when the lease is held, so other sessions are still sent to it",
      trace: [...leaseHeld.trace, "`settle` throws, and nothing after it runs"],
      assumption: "rename",
    });
  }
  violations.push(...(await checkLostCredentials()), ...(await checkSessionRead()), ...(await checkSessionTimer()));
  return { checked, violations };
}

// ---------------------------------------------------------------- rule 7: written in place

const MINE = { matcher: "Bash", hooks: [{ type: "command", command: "my-own-hook" }] };

/** Writers of files that other processes read, each run over a version that is already there. */
const FILE_WRITERS = {
  "saveConfig (config.toml)": ({ paths }) => api.saveConfig(api.createEmptyConfig(), paths),
  "saveSharedMcp (mcp.json)": ({ paths }) => api.saveSharedMcp(paths, { a: { command: "a" } }),
  "persistClaudeCredentialsBlob (.credentials.json)": ({ home }) =>
    api.persistClaudeCredentialsBlob(join(home, "claude"), { claudeAiOauth: { accessToken: "sk-ant-x" } }, "file"),
  "ensureCodexHooks (hooks.json)": ({ home, paths }) => api.ensureCodexHooks(join(home, "codex"), paths.dataDir, null),
  "writeExplicitHandoff (handoffs/<lease>.md)": ({ store }) =>
    api.writeExplicitHandoff({ store, lease: store.getLease(LEASE) ?? newLease(store), summaryMarkdown: "done so far" }),
};

/** Two launches on one account: the second reads the file while the first has it empty. */
function overlapLaunches(file, launch) {
  let value;
  const world = new World({
    onCall(site, nth, path) {
      if (site !== "readFileSync file" || path !== file || value !== undefined) return undefined;
      const other = world.cutIn(() => {
        world.onTruncated = (emptied) => {
          if (emptied === file) value = readFileSync(file, "utf8");
        };
        launch();
      });
      if (other.err) throw other.err;
      return value === undefined ? undefined : { value };
    },
  });
  const { err } = world.run(launch);
  if (err) throw err;
  return value !== undefined;
}

/** Launches one account from four processes, over and over; `damage` says what that did to it. */
async function replayOverlaps(box, call, damage) {
  const program = join(box.home, "launcher.mjs");
  writeFileSync(program, `import * as api from ${say(pathToFileURL(join(scratch, "api.mjs")).href)};
    import { mkdirSync, writeFileSync } from "node:fs";
    let launches = 0;
    for (const end = Date.now() + 5000; Date.now() < end; launches++) {
      try { ${call} } catch { /* it read half a file, and refused to go on */ }
      if (launches % 20 === 0) await new Promise((r) => setTimeout(r, 1));
    }
    console.log(launches);`);
  const runs = await Promise.all([1, 2, 3, 4].map(() => runProgram([program], { env: box.env })));
  const done = damage();
  return replayed(Boolean(done), `four real processes, no injection: ${done || "no damage this time, which is up to chance,"} after ${runs.map((r) => r.stdout.trim() || r.stderr).join(" + ")} launches`);
}

async function checkOverlaps() {
  const codex = sandbox();
  const home = join(codex.home, "codex");
  const hooks = join(home, "hooks.json");
  mkdirSync(home, { recursive: true });
  writeFileSync(hooks, say({ hooks: { PreToolUse: [MINE] } }));
  const runCodex = () => api.ensureCodexHooks(home, codex.paths.dataDir, null);
  runCodex();
  const keptOnce = readFileSync(hooks, "utf8").includes("my-own-hook");

  const grok = sandbox();
  const [source, grokHome] = [join(grok.home, "user-grok"), join(grok.home, "grok")];
  const config = join(grokHome, "config.toml");
  for (const dir of [source, grokHome]) mkdirSync(dir, { recursive: true });
  let theme = 0;
  writeFileSync(config, 'mine = "account-setting"\n');
  const runGrok = () => {
    // The user's own file changed since the last launch, so the account's copy is rewritten.
    writeFileSync(join(source, "config.toml"), `theme = "t${++theme}"\n`);
    api.mergeGrokConfig(source, grokHome, (toml) => toml);
  };
  runGrok();
  if (!keptOnce || !textOf(config).includes("account-setting")) throw new Error("A single launch no longer keeps the account's own settings");

  const violations = [];
  const judge = async ({ name, box, file, launch, call, marker, what, damage }) => {
    const before = readFileSync(file, "utf8");
    overlapLaunches(file, launch);
    if (readFileSync(file, "utf8").includes(marker)) return;
    writeFileSync(file, before);
    violations.push({
      detail: `${name}: two launches on one account at once delete for good ${what}`,
      trace: [`launch 1 opens ${basename(file)} for writing, which empties it`, "launch 2 reads it as empty", "launch 1 writes it in full", "launch 2 writes what it made from nothing"],
      assumption: "none",
      replay: await replayOverlaps(box, call, () => {
        const text = readFileSync(file, "utf8");
        return text && !text.includes(marker) ? "gone" : damage?.();
      }),
    });
  };
  await Promise.all([
    judge({
      name: "ensureCodexHooks", box: codex, file: hooks, launch: runCodex, marker: "my-own-hook",
      what: "the hooks the user put in that account's hooks.json",
      call: `api.ensureCodexHooks(${say(home)}, ${say(codex.paths.dataDir)}, null);`,
    }),
    judge({
      name: "mergeGrokConfig", box: grok, file: config, launch: runGrok, marker: "account-setting",
      what: "the settings that account's config.toml held, if the user's own config has changed since the last launch",
      damage() {
        const record = readFileSync(join(grokHome, ".hungry-agents-user-config.json"), "utf8");
        try {
          JSON.parse(record);
          return undefined;
        } catch {
          return `both wrote .hungry-agents-user-config.json at once and left ${record}, which every later launch fails to parse, so the user's settings are never shared again,`;
        }
      },
      // The user's file has changed since the last launch, each time.
      call: `const source = ${say(source)} + process.pid;
        mkdirSync(source, { recursive: true });
        writeFileSync(source + "/config.toml", 'theme = "' + process.pid + "-" + launches + '"\\n');
        api.mergeGrokConfig(source, ${say(grokHome)}, (toml) => toml);`,
    }),
  ]);
  return violations;
}

/** Real processes: one rewrites the credentials, this one reads them. */
async function replayEmptyRead() {
  const box = sandbox();
  const program = join(scratch, "rewriter.mjs");
  writeFileSync(program, `import { persistClaudeCredentialsBlob as save } from "./api.mjs";
    const blob = { claudeAiOauth: { accessToken: "sk-ant-x", refreshToken: "r".repeat(2000) } };
    for (const end = Date.now() + 1500; Date.now() < end; ) save(process.argv[2], blob, "file");`);
  const dir = join(box.home, "claude");
  api.persistClaudeCredentialsBlob(dir, { claudeAiOauth: { accessToken: "sk-ant-x" } }, "file");
  let [reads, broken, done] = [0, 0, false];
  const running = runProgram([program, dir], { env: box.env }).then(() => (done = true));
  while (!done) {
    for (let i = 0; i < 200; i++, reads++) {
      try {
        readJson(join(dir, ".credentials.json"));
      } catch {
        broken++;
      }
    }
    await new Promise((r) => setImmediate(r));
  }
  await running;
  return replayed(broken > 0, `two real processes, no injection: ${broken} of ${reads} reads found .credentials.json empty or cut short`);
}

async function checkReplaced() {
  const violations = await checkOverlaps();
  const inPlace = [];
  for (const [name, write] of Object.entries(FILE_WRITERS)) {
    const box = sandbox();
    write(box);
    const emptied = new Set();
    new World({ onTruncated: (path) => emptied.add(basename(path)) }).run(() => write(box));
    if (emptied.size) inPlace.push(name);
  }
  if (inPlace.length) {
    violations.unshift({
      detail: `written in place, so a reader can find it empty and a failed write destroys the old version: ${inPlace.join(", ")}`,
      trace: ["writeFileSync(path) opens the file with truncation", "a reader, a full disk or a killed process here finds or leaves an empty file"],
      assumption: "none",
      replay: await replayEmptyRead(),
    });
  }
  return { checked: Object.keys(FILE_WRITERS).length + 2, violations };
}

// ---------------------------------------------------------------- rule 8: no lock, or a lock nobody can clear

/** A server that answers after a moment, as a provider or an MCP server does. */
async function withServer(answer, body) {
  const server = createServer((_req, res) => setTimeout(() => res.end(say(answer)), 100));
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    return await body(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

async function checkSharedAdds() {
  const { paths } = sandbox();
  await withServer({}, (url) =>
    Promise.all(["one", "two"].map((name) => api.addSharedServer(paths, { name, server: { url: `${url}/${name}` }, tags: [] }))),
  );
  const kept = Object.keys(api.loadSharedMcp(paths));
  if (kept.length === 2) return [];
  return [{
    detail: `two \`mcp add\` at once: both report "Added", ${say(kept)} is all that mcp.json holds`,
    trace: ["both read mcp.json", "both wait for their server in detectAuth (up to 2.5 s)", "each writes the list it read plus its own server"],
    assumption: "none",
    replay: replayed(true, "live addSharedServer twice against a real local server, no injection"),
  }];
}

async function checkConfigSave() {
  const box = sandbox();
  const config = api.createEmptyConfig();
  const spec = (name) => api.buildDefaultAccountSpec({ cli: "claude", name, defaults: config.defaults, paths: box.paths });
  const probed = spec("a");
  const profile = join(box.home, "claude-profile");
  probed.env = { ...probed.env, CLAUDE_CONFIG_DIR: profile };
  config.accounts.push(probed);
  api.persistClaudeCredentialsBlob(profile, { claudeAiOauth: { accessToken: "sk-ant-x", expiresAt: Date.now() + 86_400_000 } }, "file");
  withoutKeychain(box);
  const path = process.env.PATH;
  process.env.PATH = box.env.PATH;
  try {
    const usage = { five_hour: { utilization: 10, resets_at: null }, seven_day: { utilization: 10, resets_at: null }, extra_usage: { is_enabled: true } };
    return await withServer(usage, async (url) => {
      probed.collector_options = { ...probed.collector_options, base_url: url };
      api.saveConfig(config, box.paths);
      const probe = api.probeAndRecordAccounts(api.loadConfig(box.paths), box.store, box.paths);
      const other = api.loadConfig(box.paths);
      other.accounts.push(spec("b"));
      api.saveConfig(other, box.paths);
      const { results } = await probe;
      const kept = api.loadConfig(box.paths).accounts.map((a) => a.id);
      if (kept.includes("claude:b")) {
        if (!api.loadConfig(box.paths).accounts[0].included_only) throw new Error(`The probe changed no config: ${say(results)}`);
        return [];
      }
      return [{
        detail: `an account added while a probe is running is deleted from config.toml: ${say(kept)} is left`,
        trace: ["`status` loads config.toml and asks the provider for usage", "`login` in another process adds claude:b and saves", "the probe discovers extra_usage=enabled and saves the config it loaded at the start"],
        assumption: "none",
        replay: replayed(true, "live probeAndRecordAccounts and saveConfig against a real local server, no injection"),
      }];
    });
  } finally {
    process.env.PATH = path;
  }
}

async function checkDeadRefreshLock() {
  const box = sandbox();
  const account = api.buildDefaultAccountSpec({ cli: "claude", name: "a", defaults: api.createEmptyConfig().defaults, paths: box.paths });
  const profile = join(box.home, "claude-profile");
  account.env = { ...account.env, CLAUDE_CONFIG_DIR: profile };
  mkdirSync(profile, { recursive: true });
  const lock = join(profile, ".credentials.refresh.lock");
  writeFileSync(lock, "");
  utimesSync(lock, 0, 0);
  // No credentials are stored, so past the lock there is nothing to do.
  const path = process.env.PATH;
  withoutKeychain(box);
  process.env.PATH = box.env.PATH;
  const err = await api.ensureClaudeOAuthFresh(account).then(() => null, (e) => e);
  process.env.PATH = path;
  if (!err) return [];
  return [{
    detail: `a process killed during a Claude token refresh leaves .credentials.refresh.lock, and no later refresh of that account ever succeeds ("${err.message}")`,
    trace: ["withRefreshLock takes the lock with openSync(\"wx\") and removes it in `finally`", "nothing looks at the lock's age, however old (here: 1970)", "collectClaudeQuota swallows the error, so the account goes auth_err when its token expires"],
    assumption: "none",
    replay: replayed(existsSync(lock), "live ensureClaudeOAuthFresh with a lock file from 1970, no injection"),
  }];
}

async function checkOAuthLockDenied() {
  const box = sandbox();
  const dir = join(box.paths.stateDir, "mcp-auth");
  const auth = new api.SharedOAuth("https://mcp.example.test", dir);
  auth.saveTokens({ access_token: "a", refresh_token: "r", token_type: "bearer", expires_in: 1 });
  // Whether the lock is a folder or a file.
  const refuse = ["mkdirSync", "openSync"].map((op) => ({ op, path: "\\.lock$", code: "EPERM" }));
  const out = await runWriter("refresh", { env: box.env, refuse, timeout: 5_000 });
  if (!out.killed) return [];
  return [{
    detail: "SharedOAuth.refreshIfExpiring waits for ever when its lock cannot be made: it takes every error for a held lock",
    trace: ["making the lock is refused with EPERM", "there is no lock whose age could end the wait", "it starts again, with no limit"],
    assumption: "denied",
    replay: replayed(true, `real process, still waiting when killed after ${out.ms} ms`),
  }];
}

async function checkLocked() {
  const found = [await checkSharedAdds(), await checkConfigSave(), await checkDeadRefreshLock(), await checkOAuthLockDenied()];
  return { checked: found.length, violations: found.flat() };
}

// ---------------------------------------------------------------- report

const CHECKS = {
  ReplaceCommitsOrThrows: checkReplace,
  StoreWriteNeverDropped: () => storeRule("StoreWriteNeverDropped", { "readFileSync file": [[/returned/, replayRefusedRead]] }),
  StoreWriteEnds: () => storeRule("StoreWriteEnds", { "openSync lock": [[/never/, replayLockDenied]] }),
  ThrowMeansUnchanged: () => storeRule("ThrowMeansUnchanged", {
    "rmSync lock": [[/committing|left/, replayReleaseRefused]],
    "rmSync temp": [[/./, replayTempLeft]],
  }),
  RetryFitsLockAndHook: checkRetryFits,
  SwallowedThrowKeepsState: checkSwallowed,
  SharedFilesAreReplaced: checkReplaced,
  SharedUpdatesAreLocked: checkLocked,
};

function print({ rule, checked, violations }) {
  console.log(`\n${violations.length ? "FAIL" : "PASS"}  ${rule}  (${checked} cases)\n      ${RULES[rule]}`);
  for (const [i, v] of violations.entries()) {
    console.log(`\n  ${i + 1}. ${v.detail}`);
    for (const step of v.trace) console.log(`       - ${step}`);
    console.log(`     Assumes: ${ASSUMPTIONS[v.assumption]}`);
    console.log(`     Replay: ${v.replay ? `${v.replay.confirmed ? "CONFIRMED" : "NOT CONFIRMED"}: ${v.replay.how}` : "not replayed on its own"}`);
  }
}

async function checkRule(rule) {
  api = await bundleLiveSrc();
  writeFileSync(join(scratch, "refuser.mjs"), REFUSER);
  writeFileSync(join(scratch, "writer.mjs"), WRITER);
  return { rule, property: RULES[rule], ...(await CHECKS[rule]()) };
}

/** Each rule replaces this process's clock and filesystem, so side by side they need processes of their own. */
async function checkApart(rule) {
  const { code, stdout, stderr } = await runProgram([fileURLToPath(import.meta.url), "--rule", rule, "--json"], {
    env: { ...process.env, HOME: process.env.HOME ?? scratch }, timeout: 300_000,
  });
  if (code !== 0 && code !== 1) throw new Error(`${rule} could not be checked: ${stderr}`);
  return JSON.parse(stdout).results[0];
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { rule: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean" } } }));
  } catch (err) {
    console.error(`${err.message}\n\n${HELP}`);
    return 2;
  }
  if (values.help) return console.log(HELP), 0;
  if (values.rule && !RULES[values.rule]) {
    console.error(`Unknown rule "${values.rule}". Choose one of: ${Object.keys(RULES).join(", ")}`);
    return 2;
  }
  const results = values.rule ? [await checkRule(values.rule)] : await Promise.all(Object.keys(RULES).map(checkApart));
  if (!values.json) results.forEach(print);
  if (values.json) console.log(JSON.stringify({ assumptions: ASSUMPTIONS, results }, null, 2));
  return results.some((r) => r.violations.length) ? 1 : 0;
}

process.exitCode = await main().catch((err) => {
  console.error(err);
  return 2;
});
