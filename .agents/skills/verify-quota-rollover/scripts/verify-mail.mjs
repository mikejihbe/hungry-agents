#!/usr/bin/env node
/**
 * Checks mail delivery and parent wake-up on the live `src/` code.
 *
 * - `ResultDeliveredOnce`, `NoSleepOnUnread`: breadth-first search over orderings of parent, child,
 *   watcher, rotation and resume events. Every step runs the real hook pipeline, watcher, mail store
 *   and lease code in a sandbox; only the harness around them is modelled (`World`). Each distinct
 *   counterexample is replayed through real `hook.mjs` and `cli.mjs` processes.
 * - `ConcurrentReaders`: two worker threads stepped across every SQL statement and watcher-file call.
 * - `MailBacklog`: fast-check over the mail waiting when a parent stops.
 */
import { spawn, spawnSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import * as esbuild from "esbuild";
import * as fc from "fast-check";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const RULES = ["ResultDeliveredOnce", "NoSleepOnUnread", "ConcurrentReaders", "MailBacklog"];
const HARNESSES = ["claude", "agy", "grok", "opencode", "codex"];
/** Longer than SETTLE_MS in `src/session/rotation.ts`, after which a finished turn may be moved. */
const SETTLED_MS = 3_500;
/** What marks a subagent's tool events, on the harnesses that send them to our hooks. */
const SUBAGENT = { claude: { agent_id: "a1" }, grok: { subagentType: "explore" } };
const DEAD_PID = spawnSync(process.execPath, ["-e", ""]).pid;

for (const name of Object.keys(process.env)) {
  if (/^(HUNGRY_AGENTS|REX)_|^(CLAUDE_CONFIG_DIR|GROK_HOME|CODEX_HOME)$/.test(name)) delete process.env[name];
}
process.setMaxListeners(0);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ha-verify-mail-")));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

/** Everything under here lives in memory: the search makes thousands of sandboxes, and a disk is slow. */
const MEMORY = join(scratch, "memory");

function keepInMemory() {
  const files = new Map();
  const fail = (code) => {
    throw Object.assign(new Error(code), { code });
  };
  const at = (path) => files.get(path) ?? fail("ENOENT");
  const put = (path, data) => void files.set(path, { data: String(data), mtimeMs: Date.now() });
  const within = (dir) => [...files.keys()].filter((path) => path.startsWith(`${dir}/`));
  const calls = {
    existsSync: (path) => files.has(path) || within(path).length > 0,
    readFileSync: (path) => at(path).data,
    writeFileSync: (path, data, options) => (options?.flag === "wx" && files.has(path) ? fail("EEXIST") : put(path, data)),
    openSync: (path, flag) => (flag === "wx" && files.has(path) ? fail("EEXIST") : (put(path, ""), { memory: path })),
    statSync: (path, options) => (options?.throwIfNoEntry === false ? files.get(path) : at(path)),
    renameSync: (from, to) => void (files.set(to, at(from)), files.delete(from)),
    rmSync: (path) => [path, ...within(path)].forEach((file) => files.delete(file)),
    readdirSync: (dir) => within(dir).map((path) => path.slice(dir.length + 1)).filter((name) => !name.includes("/")),
    realpathSync: (path) => path,
    mkdirSync: () => {},
  };
  for (const [name, call] of Object.entries(calls)) {
    const real = fs[name];
    fs[name] = (path, ...rest) => (String(path).startsWith(MEMORY) ? call(path, ...rest) : real(path, ...rest));
  }
  const { closeSync, writeSync } = fs;
  fs.closeSync = (fd) => fd.memory !== undefined || closeSync(fd);
  fs.writeSync = (fd, ...rest) => (fd.memory !== undefined ? put(fd.memory, rest[0]) : writeSync(fd, ...rest));
  syncBuiltinESMExports();
  const sqlite = createRequire(import.meta.url)("node:sqlite");
  const { DatabaseSync } = sqlite;
  sqlite.DatabaseSync = class extends DatabaseSync {
    constructor(path) {
      super(path.startsWith(MEMORY) ? `file:${path}?mode=memory&cache=shared` : path);
      if (path.startsWith(MEMORY)) put(path, "");
    }
  };
}
keepInMemory();

async function compile() {
  const shared = {
    bundle: true, platform: "node", target: "node22", format: "esm", absWorkingDir: REPO,
    external: ["node:*", "node-pty"], logLevel: "error", outExtension: { ".js": ".mjs" }, outdir: scratch,
  };
  const contents = `
    export { buildDefaultAccountSpec } from "./src/config/mutate.ts";
    export { KNOWN_MODELS, modelListFile } from "./src/config/models.ts";
    export { createEmptyConfig, saveConfig } from "./src/config/schema.ts";
    export { renderHookOutcome } from "./src/hooks/adapters.ts";
    export { watchForChildMail } from "./src/hooks/mail-watch.ts";
    export { runManagedHookPipeline } from "./src/hooks/managed-pipeline.ts";
    export { parseOpenCodeHookPayload, parseStdinHookPayload } from "./src/hooks/normalize.ts";
    export { runAgentsPost, runAgentsSend } from "./src/orchestration/agents-cli.ts";
    export { attachChildSession } from "./src/orchestration/attach.ts";
    export { openAgentsStore, withAgentsStore } from "./src/orchestration/db.ts";
    export { drainAgentsForHook } from "./src/orchestration/hook-drain.ts";
    export { resolveHungryPaths } from "./src/paths.ts";
    export { announceResume, isRotationDue, leaveAccount, moveLease, reopenLease } from "./src/session/rotation.ts";
    export { FsStateStore } from "./src/state/fs-store.ts";
  `;
  await Promise.all([
    esbuild.build({ ...shared, stdin: { contents, loader: "ts", resolveDir: REPO }, outdir: undefined, outExtension: undefined, outfile: join(scratch, "api.mjs") }),
    esbuild.build({
      ...shared,
      entryPoints: { cli: "src/cli/main.ts", hook: "src/hooks/hook-entry.ts", session: "src/launch/session-entry.ts" },
      banner: { js: "#!/usr/bin/env node" },
    }),
  ]);
  return import(pathToFileURL(join(scratch, "api.mjs")).href);
}

const api = await compile();

let sandboxes = 0;

/** A throwaway installation with one account per harness, all with quota to spare. */
function sandbox(root = scratch) {
  const tmp = join(root, `s${++sandboxes}`);
  const dirs = {
    HUNGRY_AGENTS_CONFIG_DIR: join(tmp, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(tmp, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(tmp, "state"),
  };
  mkdirSync(tmp);
  const paths = api.resolveHungryPaths(dirs, process.platform, tmp);
  const store = new api.FsStateStore(paths);
  const config = api.createEmptyConfig();
  for (const cli of HARNESSES) {
    const spec = api.buildDefaultAccountSpec({ cli, name: "work", defaults: config.defaults, paths });
    config.accounts.push(Object.assign(spec, { collector: "manual" }));
    const models = api.modelListFile(paths, spec.id);
    mkdirSync(dirname(models), { recursive: true });
    writeFileSync(models, JSON.stringify({ checked_at_ms: Date.now(), ok: true, models: api.KNOWN_MODELS[cli] ?? [] }));
  }
  const quota = (accountId, used) => {
    const now = Date.now();
    const ids = config.accounts.find((a) => a.id === accountId).windows.map((w) => w.id);
    store.recordAccountQuotes(accountId, (ids.length ? ids : ["__health__"]).map((window_id) => ({
      account_id: accountId, window_id, probed_at_ms: now, utilization: used, resets_at_ms: now + 3 * 3_600_000, status: "ok", latency_ms: 1,
    })));
  };
  for (const { id } of config.accounts) quota(id, 0.1);
  const lease = (cli, parent_lease_id = null) =>
    store.createLease({ account_id: `${cli}:work`, cli, tier: "medium", pid: process.pid, worktree_path: tmp, grace_remaining: 4, parent_lease_id }).lease_id;
  const env = { ...process.env, ...dirs, HOME: tmp, USERPROFILE: tmp };
  return { tmp, dirs, env, paths, store, config, quota, lease };
}

const spawnRow = (s, parent, child, root = parent) =>
  api.withAgentsStore(s.paths, (db) =>
    db.upsertSpawn({ spawn_id: child, root_lease_id: root, parent_lease_id: parent, child_lease_id: child, spawn_seq: 1, terminal_backend: "hooks_only" }));

/** What the parent's model reads in a hook's answer, by what each harness documents. */
function modelReads(harness, event, { exitCode, stdout, stderr }) {
  const out = stdout.trim() ? JSON.parse(stdout) : {};
  const stop = event === "Stop";
  return [
    exitCode === 2 && stderr,
    out.reason,
    out.continueWith,
    !stop && out.notice,
    !stop && out.hookSpecificOutput?.additionalContext,
    ...(out.injectSteps ?? []).map((step) => step.systemMessage.systemMessage),
  ].filter(Boolean).join("\n");
}

/** Runs the compiled code inside this process, on a clock and poll timer the search controls. */
class InProcess {
  static root = MEMORY;
  constructor(s) {
    this.s = s;
    this.now = Date.now();
    this.open = [];
    // An in-memory database lasts as long as something has it open.
    this.db = api.openAgentsStore(s.paths);
  }
  /** Runs `use` with the logical clock and a `setTimeout` that parks the caller until `poll`. */
  async on(watcher, use) {
    const real = { now: Date.now, setTimeout: globalThis.setTimeout };
    Date.now = () => this.now;
    if (watcher) globalThis.setTimeout = (wake) => void (watcher.wake = wake);
    try {
      const result = await use();
      if (watcher) await new Promise(setImmediate);
      return result;
    } finally {
      Date.now = real.now;
      globalThis.setTimeout = real.setTimeout;
    }
  }
  pass(ms) {
    this.now += ms;
  }
  hook(harness, event, leaseId, payload) {
    return this.on(null, () => {
      const { paths, store, config } = this.s;
      const parse = harness === "opencode" ? api.parseOpenCodeHookPayload : api.parseStdinHookPayload;
      const input = parse(JSON.stringify(payload), event);
      const verdict = api.runManagedHookPipeline({ leaseId, input, paths, store, harness, config });
      // `holdTurnOpen` in hook-entry.ts: codex's Stop goes on to watch unless this says otherwise.
      const holds = harness === "codex" && event === "Stop" && !verdict.continueWith;
      return { ...api.renderHookOutcome(harness, input, verdict), holds };
    });
  }
  post = (from, body, kind = "result") =>
    this.on(null, () => api.runAgentsPost(this.s.store, this.s.paths, { from_lease_id: from, body, kind, outcome: kind === "result" ? "succeeded" : undefined }));
  send = (from, to, body) => this.on(null, () => api.runAgentsSend(this.s.store, this.s.paths, { from_lease_id: from, to_lease_id: to, body }));
  move = (leaseId) => this.on(null, () => this.s.store.updateLease(leaseId, (l) => void (l.move_requested = true)));
  async watch(harness, leaseId) {
    const watcher = { done: false, text: undefined };
    this.open.push(watcher);
    await this.on(watcher, () => {
      void api.watchForChildMail({ leaseId, store: this.s.store, paths: this.s.paths }).then((text) => Object.assign(watcher, { done: true, text }));
    });
    return watcher;
  }
  poll = (watcher) => this.on(watcher, () => watcher.wake?.());
  /** The process is gone, but its claim file stays, as after SIGKILL. */
  kill(watcher) {
    watcher.done = true;
    const dir = join(this.s.paths.orchestrationDir, "watchers");
    for (const name of readdirSync(dir)) writeFileSync(join(dir, name), String(DEAD_PID));
  }
  async close() {
    rmSync(this.s.paths.leasesDir, { recursive: true, force: true });
    for (const watcher of this.open) await this.poll(watcher);
    this.db.close();
    rmSync(this.s.tmp, { recursive: true });
  }
}

/** The same steps through real `hook.mjs` and `cli.mjs` processes on the real clock. */
class RealProcesses {
  constructor(s) {
    this.s = s;
    this.open = [];
    this.db = api.openAgentsStore(s.paths);
    api.saveConfig(s.config, s.paths);
  }
  get now() {
    return Date.now();
  }
  on = async (_, use) => use();
  async pass(ms) {
    if (ms >= SETTLED_MS) await delay(ms);
  }
  start(program, args, leaseId, input = "") {
    const child = spawn(process.execPath, [join(scratch, `${program}.mjs`), ...args], {
      cwd: this.s.tmp, env: { ...this.s.env, HUNGRY_AGENTS_LEASE_ID: leaseId },
    });
    const run = { child, exitCode: null, stdout: "", stderr: "", done: false, text: undefined };
    child.stdout.on("data", (d) => (run.stdout += d));
    child.stderr.on("data", (d) => (run.stderr += d));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    run.exited = new Promise((ended) => child.on("close", (code) => ended(Object.assign(run, { exitCode: code, done: true }))));
    this.open.push(run);
    return run;
  }
  async hook(harness, event, leaseId, payload) {
    const run = this.start("hook", ["--harness", harness, "--event", event], leaseId, JSON.stringify(payload));
    // Only codex's Stop outlives this: it stays open as the watcher.
    if (harness === "codex" && event === "Stop") await Promise.race([run.exited, delay(1_500)]);
    else await run.exited;
    if (!run.done) return { exitCode: 0, stdout: "", stderr: "", held: run };
    run.stderr = run.stderr.replace(/^\(node:.*\n.*trace-warnings.*\n/m, "");
    return run;
  }
  async cli(leaseId, ...args) {
    const run = await this.start("cli", args, leaseId).exited;
    if (run.exitCode !== 0) throw new Error(`cli ${args.join(" ")}: ${run.stderr}`);
  }
  post = (from, body, kind = "result") => this.cli(from, "agents", "post", "--kind", kind, ...(kind === "result" ? ["--outcome", "succeeded"] : []), "--body", body);
  send = (from, to, body) => this.cli(from, "agents", "send", "--to", to, "--body", body);
  move = (leaseId) => this.cli(leaseId, "handoff", "--move", "--summary", "moving");
  async watch(harness, leaseId, held) {
    if (held) return held;
    const byHook = harness === "claude" || harness === "opencode";
    const run = this.start(...(byHook ? ["hook", ["--harness", harness, "--event", "MailWatch"]] : ["cli", ["agents", "wait"]]), leaseId);
    await this.poll(run, 700);
    return run;
  }
  async poll(run, ms = 2_600) {
    await Promise.race([run.exited, delay(ms)]);
    // A wake is exit 2 with the mail on stderr for a hook, and the printed mail otherwise.
    if (run.done) run.text = [run.exitCode === 2 && run.stderr, run.stdout].filter(Boolean).join("\n");
  }
  kill(run) {
    run.child.kill("SIGKILL");
    run.done = true;
  }
  close() {
    for (const { child } of this.open) child.kill("SIGKILL");
    this.db.close();
  }
}

/**
 * One parent with two children at work, of which the first may report twice, and what the parent's harness would do around our code.
 * Mail counts as delivered once the parent's model was given it and then got as far as another hook.
 * Assumed: agy and grok obey the Stop hook when it asks for `agents wait` in the background, and
 * start it again after each report it brings, but do not start it unasked.
 */
class World {
  trace = [];
  watchers = [];
  results = [];
  up = true;
  turn = "busy";
  childTurn = "busy";
  stint = 0;
  used = {};

  static async create(harness, Driver) {
    const w = new World();
    const s = sandbox(Driver.root);
    Object.assign(w, { s, harness, driver: new Driver(s) });
    // Leases carry the time they started, so they are made and moved on the driver's clock.
    await w.driver.on(null, () => {
      w.other = s.lease("claude");
      w.parent = s.lease(harness);
      w.child = s.lease("claude", w.parent);
      w.sibling = s.lease("claude", w.parent);
    });
    for (const child of [w.child, w.sibling]) {
      spawnRow(s, w.parent, child);
      // Their hooks have run, as they have by the time a child calls a tool to report.
      s.store.updateLease(child, (l) => void (l.harness_session_id = child));
    }
    await w.openHarness();
    return w;
  }

  lease = () => this.s.store.getLease(this.parent);

  async openHarness() {
    this.turn = "busy";
    this.continued = false;
    if (this.harness !== "grok") await this.hook("SessionStart");
    if (this.harness === "claude") await this.watch();
  }

  read(text = "") {
    for (const r of this.results) if (text.includes(r.body)) r.readIn.push({ stint: this.stint, acted: false });
  }

  async hook(event, more = {}) {
    for (const r of this.results) for (const read of r.readIn) if (read.stint === this.stint) read.acted = true;
    const outcome = await this.driver.hook(this.harness, event, this.parent, {
      session_id: `h${this.stint}`, sessionID: `h${this.stint}`, conversationId: `h${this.stint}`,
      tool_name: "Bash", tool: "bash", tool_input: { command: "ls" }, args: { command: "ls" }, ...more,
    });
    const text = modelReads(this.harness, event, outcome);
    // The answer to a subagent's call goes to the subagent.
    if (more !== SUBAGENT[this.harness]) this.read(text);
    return { ...outcome, text };
  }

  /** One call to the model, which agy and OpenCode announce with a hook. */
  async modelCall() {
    if (this.harness === "agy" || this.harness === "opencode") await this.hook("PreInvocation");
  }

  async watch(held) {
    const watcher = await this.driver.watch(this.harness, this.parent, held);
    this.watchers.push(Object.assign(watcher, { stint: this.stint, heard: false }));
    await this.settle(watcher);
  }

  /** Hands a finished watcher's text to the harness that started it, if that is still there. */
  async settle(watcher) {
    if (!watcher.done || watcher.heard) return;
    watcher.heard = true;
    if (!this.up || watcher.stint !== this.stint || !this.results.some((r) => watcher.text?.includes(r.body))) return;
    this.read(watcher.text);
    this.turn = "busy";
    await this.modelCall();
    if (this.harness === "agy" || this.harness === "grok") await this.watch();
  }

  live = () => this.watchers.filter((w) => !w.done);
  rotationDue = () => this.up && api.isRotationDue(this.lease(), this.driver.now + SETTLED_MS, "/nonexistent");

  async rotate(watchersDie) {
    await this.driver.pass(SETTLED_MS);
    if (watchersDie) for (const w of this.live()) this.driver.kill(w);
    for (const r of this.results) r.readIn = r.readIn.filter((read) => read.acted || read.stint !== this.stint);
    this.stint++;
    this.harness = HARNESSES[(HARNESSES.indexOf(this.harness) + 1) % HARNESSES.length];
    const account = this.s.config.accounts.find((a) => a.cli === this.harness);
    await this.driver.on(null, () => {
      api.leaveAccount(this.s.store, this.parent);
      api.moveLease(this.s.store, this.parent, { account_id: account.id, cli: account.cli, model_spec: account.models.medium }, 4);
    });
    await this.openHarness();
  }

  /** A tool call that does `act`, unless our hook denies it. */
  async call(act) {
    if (this.harness !== "opencode") await this.modelCall();
    const { exitCode, stdout } = await this.hook("PreToolUse");
    if (exitCode !== 2 && !/"deny"|"allow":false/.test(stdout)) {
      await act?.();
      await this.hook("PostToolUse");
    }
    if (this.harness === "opencode") await this.modelCall();
  }

  /** `[enabled, run]` for each event. Those that check `used` are limited, which bounds the search. */
  events = {
    tool: [() => this.turn === "busy", () => this.call()],
    subagentTool: [() => this.turn === "busy" && this.harness in SUBAGENT, () => this.hook("PostToolUse", SUBAGENT[this.harness])],
    stop: [() => this.turn === "busy", async () => {
      this.turn = "idle";
      const { text, holds, held } = await this.hook("Stop", { stop_hook_active: this.continued, continuationActive: this.continued });
      if (text) {
        this.continued = true;
        this.turn = "busy";
        await this.modelCall();
        if (text.includes("agents wait")) await this.watch();
        return;
      }
      this.continued = false;
      if (this.harness === "claude" || this.harness === "opencode" || holds || held) await this.watch(held);
    }],
    poll: [() => this.live().length > 0, async () => {
      for (const watcher of this.live()) {
        await this.driver.poll(watcher);
        await this.settle(watcher);
      }
    }],
    result: [() => this.childTurn === "busy" && this.used.result !== 2, () => this.report(this.child, `RESULT-${(this.used.result ?? 0) + 1}-of-child`)],
    siblingResult: [() => !this.used.siblingResult, () => this.report(this.sibling, "RESULT-of-sibling")],
    childStop: [() => this.childTurn === "busy" && this.used.result, async () => {
      this.childTurn = "idle";
      await this.driver.hook("claude", "Stop", this.child, {});
    }],
    followUp: [() => this.turn === "busy" && this.childTurn === "busy" && !this.used.followUp, () => this.call(() => this.driver.send(this.parent, this.child, "also do this"))],
    spendQuota: [() => this.up && !this.used.spendQuota && !this.used.askToMove, () => this.s.quota(`${this.harness}:work`, 0.92)],
    askToMove: [() => this.turn === "busy" && !this.used.askToMove && !this.used.spendQuota, () => this.call(() => this.driver.move(this.parent))],
    rotate: [this.rotationDue, () => this.rotate(true)],
    rotateWatcherSurvives: [() => this.rotationDue() && this.live().length > 0, () => this.rotate(false)],
    die: [() => this.up && !this.used.die, () => {
      Object.assign(this, { up: false, turn: "idle" });
      this.s.store.updateLease(this.parent, (l) => void (l.pid = DEAD_PID));
      for (const w of this.live()) this.driver.kill(w);
    }],
    resume: [() => !this.up && !this.used.resumeUnderOther, () => this.reopen()],
    resumeUnderOther: [() => !this.up && !this.used.resume, () => this.reopen(this.other)],
  };

  report(from, body) {
    this.results.push({ body, readIn: [] });
    return this.driver.post(from, body);
  }

  async reopen(under) {
    const { store, paths, config, tmp } = this.s;
    const account = config.accounts.find((a) => a.cli === this.harness);
    const to = { account_id: account.id, cli: account.cli, model_spec: account.models.medium };
    const run = { tier: "medium", pid: process.pid, worktree_path: tmp, grace_remaining: 4, parent_lease_id: under };
    await this.driver.on(null, () => {
      const lease = api.reopenLease(store, this.parent, to, run);
      api.attachChildSession(store, paths, lease, {});
      api.announceResume(store, lease);
    });
    this.up = true;
    this.stint++;
    await this.openHarness();
  }

  enabled = () => Object.keys(this.events).filter((name) => this.events[name][0]());
  async step(name) {
    await this.driver.pass(1_000);
    this.trace.push(name);
    await this.events[name][1]();
    this.used[name] = (this.used[name] ?? 0) + 1;
    const unread = this.unread();
    for (const r of this.results) if (!unread.includes(r.body)) r.takenBy ??= name;
  }

  /** Lets everything already under way finish, with the kinder outcome wherever there is a choice. */
  async finish() {
    for (let round = 0; round < 8 && this.up; round++) {
      if (this.turn === "busy") await this.step("tool").then(() => this.step("stop"));
      else if (this.rotationDue()) await this.step("rotate");
      else if (this.live().length) {
        await this.step("poll");
        if (this.turn === "idle" && round > 4) break;
      } else break;
    }
  }

  unread = () => this.driver.db.listPendingForHook(this.parent, 1_000).map((m) => m.body);

  /** What is broken now that the parent has gone to sleep. */
  verdicts() {
    if (!this.up) return [];
    const unread = this.unread();
    return this.results.flatMap(({ body, readIn, takenBy }) => {
      if (unread.includes(body)) return [["NoSleepOnUnread", null, `the parent sleeps with ${body} unread and nothing wakes it`]];
      if (readIn.length === 0) return [["ResultDeliveredOnce", takenBy, `"${takenBy}" marked ${body} read, but the parent's model never got to act on it`]];
      return readIn.length > 1 ? [["ResultDeliveredOnce", takenBy, `${body} was delivered ${readIn.length} times`]] : [];
    });
  }

  /** Two orderings that agree on all of this behave alike from here on. */
  key() {
    const { state, turn_ended_at_ms, move_requested, grace_remaining, wait_postponed } = this.lease();
    const used = ["followUp", "spendQuota", "askToMove", "die", "resume", "resumeUnderOther"].filter((name) => this.used[name]);
    const order = this.trace.filter((e) => ["result", "siblingResult", "followUp", "childStop"].includes(e));
    const told = this.driver.db.countUnread(this.child);
    return JSON.stringify([
      this.up, this.harness, this.turn, this.continued, this.childTurn, used, order, told, this.unread().length,
      this.results.map((r) => r.readIn.map((read) => [read.stint === this.stint, read.acted])), this.live().map((w) => w.stint === this.stint), state, Boolean(turn_ended_at_ms), move_requested, grace_remaining, wait_postponed,
    ]);
  }
}

async function play(harness, steps, Driver, use) {
  const world = await World.create(harness, Driver);
  try {
    for (const name of steps) await world.step(name);
    return await use(world);
  } finally {
    await world.driver.close();
  }
}

/** What the trace needed beyond an ordinary report, which tells one bug from another. */
const SPECIAL = ["siblingResult", "subagentTool", "followUp", "spendQuota", "askToMove", "rotate", "rotateWatcherSurvives", "die", "resume", "resumeUnderOther"];
const needs = (steps) => [
  ...SPECIAL.filter((name) => steps.includes(name)),
  ...(steps.filter((name) => name === "result").length > 1 ? ["same child reports twice"] : []),
];
/** Only the failures that need no more than another of the same rule already shows. */
const distinct = (failures) =>
  failures.filter((f) => !failures.some((g) => g !== f && g.rule === f.rule && g.takenBy === f.takenBy && g.needs.length < f.needs.length && g.needs.every((n) => f.needs.includes(n))));

/** Every ordering of up to `depth` events. A state that breaks a rule is reported and not taken further. */
async function search(harness, depth, only) {
  const seen = new Set();
  const failures = new Map();
  let frontier = [[]];
  for (let level = 0; level <= depth && frontier.length; level++) {
    const next = [];
    for (const steps of frontier) {
      const enabled = await play(harness, steps, InProcess, async (w) => {
        const key = w.key();
        if (seen.has(key)) return [];
        seen.add(key);
        const names = w.enabled();
        await w.finish();
        const broken = w.verdicts().filter(([rule]) => !only || rule === only);
        for (const [rule, takenBy, detail] of broken) {
          const cause = `${needs(steps).join(" + ") || "one plain result"}${takenBy ? `, taken by ${takenBy}` : ""}`;
          if (!failures.has(rule + cause)) failures.set(rule + cause, { rule, cause, takenBy, needs: needs(steps), harness, steps, detail, after: w.trace.slice(steps.length) });
        }
        return broken.length ? [] : names;
      });
      next.push(...enabled.map((name) => [...steps, name]));
    }
    frontier = next;
  }
  return { states: seen.size, failures: distinct([...failures.values()]) };
}

/** Runs part of the check in a process of its own, and returns the JSON it prints. */
async function inOwnProcess(...flags) {
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...flags], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const code = await new Promise((ended) => child.on("close", ended));
  // 1 is a rule that failed, which the JSON describes.
  if (code !== 0 && code !== 1) throw new Error(`${flags.join(" ")} ended with ${code}`);
  progress(`finished ${flags.slice(0, 2).join(" ")}`);
  return JSON.parse(out);
}

async function replay({ harness, steps, rule }) {
  const broken = await play(harness, steps, RealProcesses, (w) => w.finish().then(() => w.verdicts()));
  return broken.some(([r]) => r === rule) ? "CONFIRMED ON REAL PROCESSES" : "not reproduced on real processes";
}

/** Worker code: runs one job, stopping before each mail query and watcher-file call for its turn. */
const WORKER = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
const { turns, id, apiUrl } = workerData;
let gated = false;
// Per worker: [0] 1 when it may take a step, [1] 1 when it waits to, 2 when its job is over.
const gate = () => {
  if (!gated) return;
  Atomics.store(turns, id * 2 + 1, 1);
  Atomics.notify(turns, id * 2 + 1);
  Atomics.wait(turns, id * 2, 0);
  Atomics.store(turns, id * 2, 0);
};
const wrap = (target, name, applies) => {
  const real = target[name];
  target[name] = function (...args) {
    if (applies(this, args)) gate();
    return real.apply(this, args);
  };
};
for (const name of ["get", "all", "run"]) wrap(StatementSync.prototype, name, (s) => /messages|acks|spawns/.test(s.sourceSQL));
wrap(DatabaseSync.prototype, "exec", (_, [sql]) => /BEGIN|COMMIT/.test(sql));
for (const name of ["readFileSync", "writeFileSync", "rmSync", "openSync"]) wrap(fs, name, (_, [file]) => /watchers/.test(String(file)));
// writeFileSync opens and then writes; another process can look in between.
const write = fs.writeFileSync;
fs.writeFileSync = (file, data, options) => {
  if (!gated || !/watchers/.test(String(file))) return write(file, data, options);
  gate();
  const fd = fs.openSync(file, options?.flag ?? "w");
  gate();
  write(fd, data);
  fs.closeSync(fd);
};
syncBuiltinESMExports();
const api = await import(apiUrl);
let wake;
globalThis.setTimeout = (fn) => { wake = fn; finish({ watching: true }); };
const finish = (outcome) => {
  if (!gated) return;
  gated = false;
  parentPort.postMessage(outcome);
  Atomics.store(turns, id * 2 + 1, 2);
  Atomics.notify(turns, id * 2 + 1);
};
parentPort.on("message", async ({ job, dirs, tmp, parent, child }) => {
  if (job === "end") { wake?.(); wake = undefined; await new Promise(setImmediate); return parentPort.postMessage("ended"); }
  const paths = api.resolveHungryPaths(dirs, process.platform, tmp);
  const store = new api.FsStateStore(paths);
  gated = true;
  gate();
  try {
    if (job === "hook") finish({ text: api.drainAgentsForHook({ leaseId: parent, event: "PostToolUse", store, paths }) });
    if (job === "post") finish({ posted: api.runAgentsPost(store, paths, { from_lease_id: child, body: "RESULT", kind: "result", outcome: "succeeded" }) });
    if (job === "watch") finish({ text: await api.watchForChildMail({ leaseId: parent, store, paths }) });
  } catch (err) {
    finish({ error: String(err) });
  }
});
parentPort.postMessage("ready");
`;

const RACES = [
  { name: "two parallel PostToolUse hooks", jobs: ["hook", "hook"], mail: true },
  { name: "a PostToolUse hook and the watcher", jobs: ["hook", "watch"], mail: true },
  { name: "a child's post and the watcher", jobs: ["post", "watch"] },
  { name: "two watchers starting", jobs: ["watch", "watch"] },
  { name: "two watchers starting after one was killed", jobs: ["watch", "watch"], stale: true },
];

/** More than any job takes, unless it is trying again and again for a lock the other holds. */
const MOST_STEPS = 30;

class Pair {
  turns = new Int32Array(new SharedArrayBuffer(16));
  async open() {
    const file = join(scratch, "worker.mjs");
    writeFileSync(file, WORKER);
    this.workers = [0, 1].map((id) => new Worker(file, { workerData: { turns: this.turns, id, apiUrl: pathToFileURL(join(scratch, "api.mjs")).href } }));
    await Promise.all([0, 1].map((id) => this.answer(id)));
  }
  answer(id) {
    return new Promise((ok) => this.workers[id].once("message", ok));
  }
  /** Waits for a worker to reach its next stop. One held up by the other's transaction is let be. */
  settled(id) {
    if (Atomics.load(this.turns, id * 2 + 1) === 0) Atomics.wait(this.turns, id * 2 + 1, 0, 100);
    return Atomics.load(this.turns, id * 2 + 1);
  }
  /** Lets one worker take up to `count` steps, and returns how many it took. */
  run(id, count) {
    let taken = 0;
    while (taken < count && this.settled(id) === 1) {
      Atomics.store(this.turns, id * 2 + 1, 0);
      Atomics.store(this.turns, id * 2, 1);
      Atomics.notify(this.turns, id * 2);
      taken++;
    }
    this.settled(id);
    return taken;
  }
  /** The first worker takes `a` steps, the second `b`, then the first and the second finish. */
  async schedule({ jobs, mail, stale }, a, b) {
    const s = sandbox();
    const parent = s.lease("claude");
    const child = s.lease("claude", parent);
    spawnRow(s, parent, child);
    if (mail) api.runAgentsPost(s.store, s.paths, { from_lease_id: child, body: "RESULT", kind: "result", outcome: "succeeded" });
    const claim = join(s.paths.orchestrationDir, "watchers", `${parent}-${s.store.getLease(parent).started_at_ms}.pid`);
    if (stale) {
      mkdirSync(dirname(claim), { recursive: true });
      writeFileSync(claim, String(DEAD_PID));
    }
    this.turns.fill(0);
    const answers = jobs.map((job, id) => {
      const answer = this.answer(id);
      this.workers[id].postMessage({ job, dirs: s.dirs, tmp: s.tmp, parent, child });
      return answer;
    });
    // Both have to be at their first stop, however long loading takes.
    for (const id of [0, 1]) while (this.settled(id) === 0);
    const took = [this.run(0, a), this.run(1, b)];
    while ([0, 1].some((id) => this.settled(id) !== 2)) [0, 1].forEach((id) => this.run(id, MOST_STEPS));
    const outcomes = await Promise.all(answers);
    const unread = api.withAgentsStore(s.paths, (db) => db.countUnread(parent));
    const broken = raceVerdict({ jobs, mail }, outcomes, unread)
      ?? (stale && readFileSync(claim, "utf8") === String(DEAD_PID) ? "neither watcher took over the dead one's claim" : null);
    rmSync(s.paths.leasesDir, { recursive: true, force: true });
    await Promise.all([0, 1].map((id) => {
      const answer = this.answer(id);
      this.workers[id].postMessage({ job: "end" });
      return answer;
    }));
    rmSync(s.tmp, { recursive: true, force: true });
    return { took, broken };
  }
}

function raceVerdict({ jobs, mail }, outcomes, unread) {
  const error = outcomes.find((o) => o.error)?.error;
  if (error) return `a reader failed: ${error}`;
  const got = outcomes.filter((o) => o.text?.includes("RESULT")).length;
  const watching = outcomes.filter((o) => o.watching).length;
  if (got > 1) return "both readers delivered the same result";
  if (mail && got === 0) return "neither reader delivered the result";
  if (jobs[0] === "post" && got === 0 && !(unread && watching)) return "the watcher left without the result";
  if (jobs[0] === "watch" && watching !== 1) return `${watching} watchers are running for one parent`;
  return null;
}

async function races() {
  const pair = new Pair();
  await pair.open();
  const failures = [];
  let schedules = 0;
  for (const race of RACES) {
    const broken = [];
    for (let a = 0, more = true; more; a++) {
      for (let b = 0; b <= MOST_STEPS; b++) {
        const { took, broken: detail } = await pair.schedule(race, a, b);
        schedules++;
        if (detail) broken.push({ a, b, detail });
        more = took[0] === a;
        if (took[1] < b || !more) break;
      }
    }
    const seen = Map.groupBy(broken, (f) => f.detail);
    for (const [detail, all] of seen) {
      const { a, b } = all[0];
      failures.push({
        rule: "ConcurrentReaders", cause: race.name, detail: `${detail} (${all.length} schedules)`,
        steps: [`${race.jobs[0]} takes ${a} steps`, `${race.jobs[1]} takes ${b}`, "both finish"], replayed: "CONFIRMED ON REAL WORKER THREADS",
      });
    }
  }
  await Promise.all(pair.workers.map((w) => w.terminate()));
  return { schedules, failures };
}

/** Whatever mail is waiting when a parent stops, each result and question in it gets through once. */
async function backlog(runs, seed) {
  const text = fc.string({ unit: "grapheme", maxLength: 12 });
  // Progress notes first, since mail is read a batch at a time and only a result or question wakes.
  const notes = fc.array(fc.tuple(fc.constant("status"), text), { maxLength: 45, size: "max" });
  const rest = fc.array(fc.tuple(fc.constantFrom("status", "result", "question"), text), { maxLength: 10 });
  const mail = fc.tuple(notes, rest).map(([first, then]) => [...first, ...then]);
  let smallest;
  const property = fc.asyncProperty(fc.constantFrom(...HARNESSES), mail, async (harness, posts) => {
    const broken = await play(harness, [], InProcess, async (w) => {
      await w.step("stop");
      if (w.turn === "busy") await w.step("stop");
      for (const [i, [type, text]] of posts.entries()) {
        const body = `${type}#${i}# ${text}`;
        if (type !== "status") w.results.push({ body, readIn: [] });
        w.driver.pass(1);
        await w.driver.post(w.child, body, type);
      }
      await w.finish();
      return w.verdicts();
    });
    if (broken.length) {
      // Shrinking ends on the smallest failure, so the last one seen is the one to report.
      smallest = { harness, posts, detail: broken[0][2] };
      throw new Error(smallest.detail);
    }
  });
  try {
    await fc.assert(property, { numRuns: runs, seed });
    return { runs, failures: [] };
  } catch (err) {
    if (!smallest) throw err;
  }
  const { harness, posts, detail } = smallest;
  const kinds = Object.entries(Object.groupBy(posts, ([k]) => k)).map(([k, all]) => `${all.length} ${k}`).join(", ");
  const replayed = await play(harness, [], RealProcesses, async (w) => {
    await w.step("stop");
    if (w.turn === "busy") await w.step("stop");
    for (const watcher of w.live()) w.driver.kill(watcher);
    // Posted straight to the store, as one process per message would take a minute.
    for (const [i, [type]] of posts.entries()) {
      if (type !== "status") w.results.push({ body: `${type}#${i}#`, readIn: [] });
      api.runAgentsPost(w.s.store, w.s.paths, { from_lease_id: w.child, body: `${type}#${i}#`, kind: type, outcome: type === "result" ? "succeeded" : undefined });
    }
    await w.watch();
    await w.finish();
    return w.verdicts().length ? "CONFIRMED ON REAL PROCESSES" : "not reproduced on real processes";
  });
  return { runs, failures: [{ rule: "MailBacklog", cause: `${kinds} waiting`, harness, steps: ["stop", `child posts ${kinds}`], detail, replayed }] };
}

/**
 * The one part `World` cannot vouch for, that a watcher outlives a rotation: `session.mjs` moves a
 * fake claude that has to be killed to a fake agy, while the hook claude started is still running.
 */
async function sessionRotation() {
  const s = sandbox();
  for (const cli of ["grok", "opencode", "codex"]) s.quota(`${cli}:work`, 0.99);
  api.saveConfig(s.config, s.paths);
  const bin = join(s.tmp, "bin");
  const log = join(s.tmp, "log");
  const hook = JSON.stringify(join(scratch, "hook.mjs"));
  mkdirSync(bin);
  const fake = (name, body) =>
    writeFileSync(join(bin, name), `#!/usr/bin/env node
const { spawn, spawnSync } = require("node:child_process");
const note = (line) => require("node:fs").appendFileSync(${JSON.stringify(log)}, line + "\\n");
const hook = (event) => spawnSync(process.execPath, [${hook}, "--harness", "${name}", "--event", event], { input: "{}", encoding: "utf8" });
if (process.argv.includes("models") || process.argv.includes("--version")) process.exit(1);
${body}`, { mode: 0o755 });
  fake("claude", `process.on("SIGTERM", () => {});
const lease = process.env.HUNGRY_AGENTS_LEASE_ID;
note("claude " + lease);
setTimeout(() => {
  spawnSync(process.execPath, [${JSON.stringify(join(scratch, "cli.mjs"))}, "handoff", "--move", "--summary", "go on"]);
  hook("Stop");
  spawn(process.execPath, [${hook}, "--harness", "claude", "--event", "MailWatch"], { stdio: ["ignore", "ignore", "pipe"] });
}, 2000);
setInterval(() => {}, 1000);`);
  // One turn, a rest in which the child reports, and a second turn.
  fake("agy", `hook("PreInvocation");
note("agy stopped " + hook("Stop").stdout.trim());
setTimeout(() => {
  note("agy heard " + hook("PreInvocation").stdout.trim());
  process.exit(0);
}, 6000);`);
  for (const name of ["grok", "opencode", "codex"]) fake(name, "process.exit(1);");
  const env = { ...s.env, PATH: `${bin}${delimiter}${process.env.PATH}`, HUNGRY_AGENTS_FORCE_ACCOUNT: "claude:work", HUNGRY_AGENTS_TIER: "medium" };
  const session = spawn(process.execPath, [join(scratch, "session.mjs"), "--cli", "claude", "--", "do it"], { cwd: s.tmp, env, stdio: "ignore" });
  const ended = new Promise((done) => session.on("close", done));
  const logged = () => {
    try {
      return readFileSync(log, "utf8");
    } catch {
      return "";
    }
  };
  const until = async (pattern) => {
    for (let i = 0; i < 400 && !pattern.test(logged()); i++) await delay(100);
    const found = pattern.exec(logged());
    if (!found) throw new Error(`session.mjs replay never logged ${pattern}: ${logged()}`);
    return found;
  };
  try {
    const [, parent] = await until(/claude (\S+)/);
    const child = s.lease("claude", parent);
    spawnRow(s, parent, child);
    const [, answer] = await until(/^agy stopped (.*)$/m);
    api.runAgentsPost(s.store, s.paths, { from_lease_id: child, body: "RESULT-after-move", kind: "result", outcome: "succeeded" });
    await ended;
    const unread = api.withAgentsStore(s.paths, (db) => db.countUnread(parent));
    if (logged().includes("RESULT-after-move") && answer.includes("agents wait")) return [];
    return [{
      rule: "ResultDeliveredOnce", cause: "session.mjs moves claude to agy while claude's MailWatch hook still runs",
      steps: ["claude stops", "session.mjs kills claude", "agy stops", "child posts a result"],
      detail: `agy's Stop hook answered ${answer} instead of asking for a new watcher; the result then went to ${unread ? "nobody, and is unread" : "the watcher claude left behind"}`,
      replayed: "CONFIRMED ON REAL session.mjs",
    }];
  } finally {
    session.kill("SIGKILL");
  }
}

const { values } = parseArgs({
  options: {
    rule: { type: "string" },
    harness: { type: "string" },
    depth: { type: "string", default: "5" },
    runs: { type: "string", default: "60" },
    seed: { type: "string", default: "424242" },
    search: { type: "string" },
    steps: { type: "string" },
    json: { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (values.help || (values.rule && !RULES.includes(values.rule)) || (values.harness && !HARNESSES.includes(values.harness))) {
  console.log(`verify-mail.mjs [--rule <${RULES.join("|")}>] [--harness <${HARNESSES.join("|")}>] [--depth 5] [--runs 60] [--seed 424242] [--json]\n\n--steps <a,b,...> [--harness <h>]  play one ordering, in memory and through real processes`);
  process.exit(values.help ? 0 : 2);
}
if (values.search) {
  process.stdout.write(JSON.stringify(await search(values.search, Number(values.depth), values.rule)));
  process.exit(0);
}
if (values.steps) {
  for (const Driver of [InProcess, RealProcesses]) {
    const result = await play(values.harness ?? "claude", values.steps.split(","), Driver, (w) => w.finish().then(() => ({ trace: w.trace, broken: w.verdicts() })));
    console.log(Driver.name, result.trace.join(" -> "), result.broken);
  }
  process.exit(0);
}

const wants = (rule) => !values.rule || rule === values.rule;
const failures = [];
const bounds = {};
const progress = (what) => console.error(`[${(performance.now() / 1000).toFixed(0)}s] ${what}`);
async function checkModel() {
  const flags = ["--depth", values.depth, ...(values.rule ? ["--rule", values.rule] : [])];
  const byCause = new Map();
  await Promise.all((values.harness ? [values.harness] : HARNESSES).map(async (harness) => {
    const found = await inOwnProcess("--search", harness, ...flags);
    bounds[harness] = `${found.states} states`;
    for (const f of found.failures) byCause.set(f.rule + f.cause, [...(byCause.get(f.rule + f.cause) ?? []), f]);
  }));
  const shortest = [...byCause.values()].map((all) => ({ ...all.reduce((a, b) => (b.steps.length < a.steps.length ? b : a)), harnesses: all.map((f) => f.harness) }));
  const replays = shortest.map(async (f) => ({ ...f, replayed: await replay(f) }));
  failures.push(...(await Promise.all([...replays, ...(wants("ResultDeliveredOnce") ? [sessionRotation()] : [])])).flat());
}

if (values.rule === "ConcurrentReaders") {
  const found = await races();
  bounds.races = `${found.schedules} schedules`;
  failures.push(...found.failures);
} else if (values.rule === "MailBacklog") {
  const found = await backlog(Number(values.runs), Number(values.seed));
  bounds.backlog = `${found.runs} runs`;
  failures.push(...found.failures);
} else {
  const others = values.rule ? [] : ["ConcurrentReaders", "MailBacklog"];
  const [, ...found] = await Promise.all([
    checkModel(),
    ...others.map((rule) => inOwnProcess("--rule", rule, "--json", "--runs", values.runs, "--seed", values.seed)),
  ]);
  for (const part of found) {
    Object.assign(bounds, part.bounds);
    failures.push(...part.failures);
  }
}

if (values.json) console.log(JSON.stringify({ bounds, failures }, null, 2));
else {
  console.log(`Bounds: ${Object.entries(bounds).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  for (const rule of RULES.filter((r) => wants(r))) {
    const broken = failures.filter((f) => f.rule === rule);
    console.log(`${broken.length ? "FAIL" : "PASS"}  ${rule}`);
    for (const f of broken) {
      console.log(`  - ${f.cause}${f.harnesses ? ` [${f.harnesses.join(", ")}]` : ""}`);
      console.log(`      ${[...(f.harness ? [`on ${f.harness}`] : []), ...f.steps].join(" -> ")}`);
      console.log(`      ${f.detail}. Replay: ${f.replayed}`);
    }
  }
}
process.exit(failures.length ? 1 : 0);
