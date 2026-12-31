#!/usr/bin/env node
/**
 * Formal verification of how a session ends: exit, close and resume.
 *
 * 1. Lifecycle model: a breadth-first search over the live closeChild, reopenLease
 *    and reapDeadLeases, with a modelled process table (pids, `ps`, signals, host name).
 * 2. Schedules: every order of two workers with up to two preemptions, stepping the
 *    live code through its `node:fs` calls on one lease.
 * 3. Exit decisions: every bounded input to the live hasMoreToDo and isRotationDue.
 * 4. Replays each finding on the unmodified entrypoints, or on unmodified code in
 *    worker threads, with real processes.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import * as esbuild from "esbuild";
// Importing this also strips HUNGRY_AGENTS_* and REX_* from our environment.
import {
  buildDist,
  ESBUILD_OPTIONS,
  GATED_WORKER_PRELUDE,
  gatedFsPlugin,
  makeScratchRoot,
  REPO_ROOT,
  TwoWorkerScheduler,
} from "./verify-rollover.mjs";

const RULES = {
  FinishedSessionExits: {
    property:
      "Once a session's work is finished, its process exits: a child that has reported and a root that said it is done are never moved to another account or left waiting for one, and closing a finished child ends it.",
    harm: "A finished session holds its terminal and its caller for hours waiting for quota, then starts another agent on work that is already done.",
  },
  CloseReportsStop: {
    property: "`close` reports `stopped: true` exactly when no process of that session, neither session.mjs nor its harness, is still running. It may say it cannot tell only when `ps` is unusable and one of the session's pids is in use.",
    harm: "A parent is told its child stopped while the agent keeps editing the same tree, or is told a child that ended long ago cannot be stopped.",
  },
  CloseSparesOthers: {
    property: "`close` signals only the session it was asked to close, never a process that was later given the same pid.",
    harm: "Closing a dead child kills another session in the middle of its work.",
  },
  OneProcessPerSession: {
    property: "A session is never run by two processes at once: a resume is refused while any process of that session is still running, and otherwise only when `ps` is unusable and one of the session's pids is in use. Its lease never says EXITED while it runs.",
    harm: "Two agents carry on the same task in the same tree under one lease, overwriting each other's files and answering the same parent.",
  },
};

const DEPTH = 5;
const HARNESSES = ["claude", "agy", "grok", "opencode", "codex"];

const HELP = `Usage: node --disable-warning=ExperimentalWarning .agents/skills/verify-quota-rollover/scripts/verify-exit.mjs [options]

Checks how sessions exit, close and resume, against live src/ code.

Options:
  --rule <name>   Check only one rule (${Object.keys(RULES).join(" | ")})
  --json          Print a JSON report
  --help, -h      Show this help

Exit codes: 0 every rule holds, 1 a rule fails, 2 bad option or src/ has drifted from this script.`;

// ---------------------------------------------------------------- bundling

/** Swaps what close.ts, processes.ts and friends ask the operating system for the modelled answers. */
const modelledOsPlugin = {
  name: "modelled-processes",
  setup(build) {
    const shim = (filter, importer, contents) => {
      const path = `modelled-${filter.source}`;
      build.onResolve({ filter }, (args) => (importer.test(args.importer) ? { path, namespace: "modelled" } : null));
      build.onLoad({ filter: /./, namespace: "modelled" }, (args) => (args.path === path ? { loader: "js", contents } : null));
    };
    const close = /src[/\\]orchestration[/\\]close\.ts$/;
    const asksSystem = /src[/\\](orchestration[/\\]close|state[/\\]processes)\.ts$/;
    shim(/^node:child_process$/, asksSystem, "export const execFileSync = (file, args) => globalThis.__haExec(file, args);");
    shim(/^node:timers\/promises$/, close, "export const setTimeout = async () => globalThis.__haTick();");
    shim(
      /^node:os$/,
      /src[/\\](orchestration[/\\]close|session[/\\]rotation|state[/\\](fs-store|processes))\.ts$/,
      'export * from "node:os"; export const hostname = () => globalThis.__haHostname();',
    );
  },
};
// The model answers as macOS does on every system: Linux reads /proc instead, which only the replays there cover.
const MODELLED = { plugins: [modelledOsPlugin], define: { "process.kill": "globalThis.__haKill", "process.platform": '"darwin"' } };
/** What `ioreg` prints. The machine stays the same whatever its host name. */
const MACHINE = '"IOPlatformUUID" = "THIS-MACHINE"';

const exposeHasMoreToDo = {
  name: "expose-has-more-to-do",
  setup(build) {
    build.onLoad({ filter: /src[/\\]launch[/\\]session-entry\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      const contents = source.replace("runSession().catch(", "export { hasMoreToDo }; if (false) runSession().catch(");
      if (contents === source || !source.includes("function hasMoreToDo(")) {
        throw new Error("Drift detected in src/launch/session-entry.ts: expected `function hasMoreToDo(` and `runSession().catch(`.");
      }
      return { loader: "ts", contents };
    });
  },
};

const API_SOURCE = `
  export { buildDefaultAccountSpec, buildDefaultWindowSpec } from "./src/config/mutate.ts";
  export { createEmptyConfig, saveConfig } from "./src/config/schema.ts";
  export { hasMoreToDo } from "./src/launch/session-entry.ts";
  export { closeChild } from "./src/orchestration/close.ts";
  export { withAgentsStore } from "./src/orchestration/db.ts";
  export { resolveHungryPaths } from "./src/paths.ts";
  export { readSessionTask } from "./src/session/launch-request.ts";
  export { isRotationDue, reopenLease } from "./src/session/rotation.ts";
  export { FsStateStore } from "./src/state/fs-store.ts";
`;

const WORKER_SOURCE = `
  ${GATED_WORKER_PRELUDE}
  import { closeChild } from "./src/orchestration/close.ts";
  import { resolveHungryPaths } from "./src/paths.ts";
  import { reopenLease } from "./src/session/rotation.ts";
  import { FsStateStore } from "./src/state/fs-store.ts";

  // Modelled pids are 900000 + a slot of ctrl that says whether the process is alive.
  const slot = (pid) => pid - 900000;
  // The parent lease has this process's own pid.
  const isUp = (pid) => pid === process.pid || (slot(pid) > 9 && slot(pid) < 16 && Atomics.load(ctrl, slot(pid)) === 1);
  globalThis.__haKill = (pid, signal) => {
    if (!isUp(pid)) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    if (signal !== 0) Atomics.store(ctrl, slot(pid), 0);
    return true;
  };
  globalThis.__haExec = (file, args) => {
    if (file.endsWith("ioreg")) return ${JSON.stringify(MACHINE)};
    if (!isUp(Number(args[1]))) throw new Error("no such process");
    return args.at(-1) === "lstart=" ? "Ss start of " + args[1] : "node session.mjs";
  };
  globalThis.__haTick = () => {};
  globalThis.__haHostname = () => ${JSON.stringify(hostname())};

  serveTasks(({ op, dirs, home, leaseId, parentId, pid }) => {
    const store = new FsStateStore(resolveHungryPaths(dirs, process.platform, home));
    if (op === "reap") return store.reapDeadLeases();
    if (op === "close") return closeChild(store, store.paths, { child_lease_id: leaseId, actor_lease_id: parentId, force: true });
    // The session.mjs that resumes is itself running.
    if (slot(pid) > 9 && slot(pid) < 16) Atomics.store(ctrl, slot(pid), 1);
    return reopenLease(
      store,
      leaseId,
      { account_id: "claude:b", cli: "claude", model_spec: {} },
      { tier: "medium", pid, worktree_path: home, grace_remaining: 2 },
    );
  });
`;

async function compile(scratch) {
  const build = (name, contents, { plugins = [], define = {} } = {}) =>
    esbuild.build({
      ...ESBUILD_OPTIONS,
      outfile: join(scratch, name),
      stdin: { loader: "ts", resolveDir: REPO_ROOT, contents },
      plugins,
      define,
    });
  await Promise.all([
    build("model-api.mjs", API_SOURCE, { ...MODELLED, plugins: [...MODELLED.plugins, exposeHasMoreToDo] }),
    build("real-api.mjs", API_SOURCE, { plugins: [exposeHasMoreToDo] }),
    build("model-worker.mjs", WORKER_SOURCE, { ...MODELLED, plugins: [...MODELLED.plugins, gatedFsPlugin] }),
    build("real-worker.mjs", WORKER_SOURCE, { plugins: [gatedFsPlugin] }),
    buildDist(join(scratch, "dist")),
  ]);
  const load = (name) => import(pathToFileURL(join(scratch, name)).href);
  return { model: await load("model-api.mjs"), real: await load("real-api.mjs") };
}

function makeInstall(api, scratch, name) {
  const home = join(scratch, name);
  mkdirSync(home, { recursive: true });
  const dirs = {
    HUNGRY_AGENTS_CONFIG_DIR: join(home, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(home, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(home, "state"),
  };
  const paths = api.resolveHungryPaths(dirs, process.platform, home);
  const store = new api.FsStateStore(paths);
  const lease = (fields) =>
    store.createLease({ account_id: "claude:a", cli: "claude", tier: "medium", worktree_path: home, grace_remaining: 2, ...fields });
  return { home, dirs, paths, store, lease };
}

// ---------------------------------------------------------------- 1. lifecycle model

const PARENT_PID = 1000;
/** The process table and machine that the modelled close, resume and reap see. */
let world;

const isAlive = (run) => run.session || run.harness;

function installWorld() {
  globalThis.__haKill = (pid, signal) => {
    const proc = world.procs[pid];
    if (!proc) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    if (signal !== 0) world.signalled.push(pid);
    if (signal === "SIGKILL") endHarness(world.runs.find((r) => r.harnessPid === pid && r.harness));
    return true;
  };
  globalThis.__haExec = (file, args) => {
    if (file.endsWith("ioreg")) return MACHINE;
    const proc = world.procs[Number(args[1])];
    if (!world.ps) throw Object.assign(new Error("spawnSync ps ENOENT"), { code: "ENOENT" });
    if (!proc) throw new Error("no such process");
    return args.at(-1) === "lstart=" ? `Ss ${proc.started}` : proc.command;
  };
  globalThis.__haHostname = () => world.host;
  // session.mjs passes SIGTERM on, and once its harness is gone records the end and exits.
  globalThis.__haTick = () => {
    for (const pid of world.signalled) {
      const run = world.runs.find((r) => (r.pid === pid && r.session) || (r.harnessPid === pid && r.harness));
      if (run && world.harnessObeys) endHarness(run);
    }
  };
}

function endHarness(run) {
  if (!run) return;
  run.harness = false;
  delete world.procs[run.harnessPid];
  if (run.session) endRun(run);
}

function endRun(run) {
  world.store.updateLease(world.leaseId, (l) => {
    Object.assign(l, { state: "EXITED", ended_at_ms: Date.now() });
    delete l.harness;
  });
  killRun(run);
}

function killRun(run) {
  Object.assign(run, { session: false, harness: false });
  delete world.procs[run.pid];
  delete world.procs[run.harnessPid];
}

const latest = () => world.runs.at(-1);

const newProcess = (command) => ({ command, started: `start ${world.started++}` });

function startRun() {
  const run = { pid: 2001 + world.runs.length, harnessPid: 3001 + world.runs.length, session: true, harness: true };
  world.runs.push(run);
  world.procs[run.pid] = newProcess("ha:claude");
  world.procs[run.harnessPid] = newProcess("claude");
  return run;
}

/** What session-entry.ts records once its harness is running. */
const harnessOf = ({ harnessPid: pid }) => ({ pid, started: world.procs[pid].started });

/** With no `ps`, a pid in use looks the same whether the session has it or a later process does. */
const cannotTell = () => !world.ps && [latest().pid, latest().harnessPid].some((pid) => world.procs[pid]);

/** What can happen to a session. `fault` marks what a healthy machine does not do every day. */
const ACTIONS = {
  "session finishes and exits": { when: () => latest().session, run: () => endRun(latest()) },
  "session.mjs and its harness die without recording it (power loss, kill -9)": {
    fault: "crash",
    when: () => latest().session,
    run: () => killRun(latest()),
  },
  "session.mjs alone is killed (kill -9, out of memory); its harness runs on": {
    fault: "session.mjs killed",
    when: () => latest().session,
    run() {
      latest().session = false;
      delete world.procs[latest().pid];
    },
  },
  "the harness that ran on ends by itself": {
    when: () => !latest().session && latest().harness,
    run: () => endHarness(latest()),
  },
  "the system gives the dead harness's pid to another session": {
    fault: "harness pid reused",
    when: () => !latest().harness && !world.procs[latest().harnessPid],
    run: () => void (world.procs[latest().harnessPid] = newProcess("ha:claude")),
  },
  "the system gives the dead session's pid to another session": {
    fault: "pid reused by a session",
    when: () => !latest().session && !world.procs[latest().pid],
    run: () => void (world.procs[latest().pid] = newProcess("ha:claude")),
  },
  "the system gives the dead session's pid to an unrelated process": {
    fault: "pid reused by a stranger",
    when: () => !latest().session && !world.procs[latest().pid],
    run: () => void (world.procs[latest().pid] = newProcess("node editor.mjs")),
  },
  "the machine's host name changes": {
    fault: "host renamed",
    when: () => world.host === "old-name",
    run: () => void (world.host = "new-name"),
  },
  "reapDeadLeases()": { when: () => true, run: () => void world.store.reapDeadLeases() },
  "resume: reopenLease() from a new session.mjs": {
    when: () => world.runs.length < 3,
    run(api) {
      const undecided = cannotTell();
      const before = world.runs.filter(isAlive);
      const run = startRun();
      const { pid } = run;
      try {
        api.reopenLease(
          world.store,
          world.leaseId,
          { account_id: "claude:b", cli: "claude", model_spec: {} },
          { tier: "medium", pid, worktree_path: "/", grace_remaining: 2 },
        );
        world.store.updateLease(world.leaseId, (l) => void (l.harness = harnessOf(run)));
      } catch (err) {
        if (!/is still running/.test(err.message)) throw err;
        killRun(run);
        world.runs.pop();
        if (before.length === 0 && !undecided) return { OneProcessPerSession: `The resume was refused with nothing of that session running: ${err.message}` };
      }
      const live = world.runs.filter(isAlive);
      if (live.length > 1) return { OneProcessPerSession: `${live.length} live processes run this session (pids ${live.map((r) => r.pid).join(", ")}).` };
    },
  },
  "closeChild()": {
    when: () => true,
    async run(api) {
      world.signalled = [];
      const own = world.runs.flatMap((r) => [...(r.session ? [r.pid] : []), ...(r.harness ? [r.harnessPid] : [])]);
      const { closed } = await api.closeChild(world.store, world.store.paths, {
        child_lease_id: world.leaseId,
        actor_lease_id: world.parentId,
        force: true,
      });
      const { stopped, detail } = closed.at(-1);
      const live = world.runs.filter(isAlive);
      const strangers = world.signalled.filter((pid) => !own.includes(pid));
      const broken = {};
      const declined = !stopped && cannotTell() && /cannot tell/.test(detail);
      if (stopped !== (live.length === 0) && !declined) {
        const what = live.map((r) => (r.session ? `session.mjs ${r.pid} and its harness` : `the harness of session.mjs ${r.pid}`)).join(", ");
        broken.CloseReportsStop = `closeChild said stopped=${stopped} ("${detail}") while ${what || "nothing of that session"} was running.`;
      }
      if (strangers.length > 0) broken.CloseSparesOthers = `closeChild signalled pid ${strangers[0]}, which belongs to another session.`;
      if (live.some((r) => r.session && world.signalled.includes(r.pid))) {
        broken.FinishedSessionExits = `A reported child is still running after close (${detail}): nothing escalates past the one SIGTERM.`;
      }
      return broken;
    },
  },
};

const MACHINES = [
  { faults: [], ps: true, harnessObeys: true },
  { faults: ["no usable ps"], ps: false, harnessObeys: true },
  { faults: ["harness ignores SIGTERM"], ps: true, harnessObeys: false },
];

async function searchLifecycles(api, scratch) {
  installWorld();
  const { store, lease } = makeInstall(api, scratch, "lifecycle");
  const findings = [];
  const stats = { states: 0, transitions: 0 };
  const seen = new Set();
  world = { host: "old-name" };
  const parentId = lease({ pid: PARENT_PID }).lease_id;
  const leaseId = lease({ pid: 2001, parent_lease_id: parentId }).lease_id;
  const first = store.getLease(leaseId);

  const load = (node) => {
    world = { ...structuredClone(node.world), store };
    store.saveLease(node.lease);
  };
  const save = (steps, faults) => {
    const { store: _, ...plain } = world;
    return { world: structuredClone(plain), lease: store.getLease(leaseId), steps, faults };
  };
  let frontier = MACHINES.map(({ faults, ...machine }) => {
    world = { ...machine, host: "old-name", runs: [], signalled: [], started: 0, store, leaseId, parentId };
    world.procs = { [PARENT_PID]: newProcess("ha:claude") };
    const run = startRun();
    store.saveLease({ ...first, pid_started: world.procs[run.pid].started, harness: harnessOf(run) });
    return save(["A child session is running" + (faults.length ? ` (${faults[0]})` : "")], faults);
  });

  for (let depth = 0; depth < DEPTH; depth++) {
    const next = [];
    for (const node of frontier) {
      for (const [name, action] of Object.entries(ACTIONS)) {
        load(node);
        if (!action.when()) continue;
        stats.transitions++;
        const broken = (await action.run(api)) ?? {};
        const faults = [...new Set([...node.faults, ...(action.fault ? [action.fault] : [])])].sort();
        const after = save([...node.steps, name], faults);
        for (const [rule, detail] of Object.entries(broken)) {
          // A finding that needs only some of these faults already explains this one.
          const explained = findings.some((f) => f.rule === rule && f.faults.every((fault) => faults.includes(fault)));
          // session-entry.ts is not in this model, which takes it to pass SIGTERM on once. Only a replay can say so.
          const settledByReplay = rule === "FinishedSessionExits";
          if (!explained) findings.push({ rule, detail, faults, steps: after.steps, settledByReplay });
        }
        const { lease: l } = after;
        const key = JSON.stringify([after.world.runs, after.world.procs, after.world.host, after.world.ps, after.world.harnessObeys, l.state, l.pid, l.host, l.pid_started, l.harness]);
        if (Object.keys(broken).length > 0 || seen.has(key)) continue;
        seen.add(key);
        next.push(after);
      }
    }
    stats.states += next.length;
    frontier = next;
  }
  return { findings, stats };
}

// ---------------------------------------------------------------- 2. two-worker schedules

const [DEAD, FIRST, SECOND, PROBE] = [900010, 900011, 900012, 900013];
const RACES = {
  "resume and resume": { ops: ["resume", "resume"] },
  "reapDeadLeases and resume": { ops: ["reap", "resume"] },
  "closeChild and resume": { ops: ["close", "resume"] },
};

const atLock = (scheduler, w) => /^statSync\(.*\.lock\)$/.test(scheduler.label(w));

/** Takes up to `n` steps on shared files. False when the worker finished, or waits for the other's lock, first. */
function takeTurns(scheduler, w, n, trace) {
  for (let taken = 0; taken < n; ) {
    if (scheduler.status(w) !== 1 || atLock(scheduler, w)) return false;
    // Nobody else sees a temporary file, so a switch there changes nothing.
    if (!scheduler.label(w).includes(".tmp)")) taken++;
    scheduler.step(w, trace);
  }
  return true;
}

function runOut(scheduler, [a, b], trace) {
  for (let turn = 0; turn < 20; turn++) {
    const w = turn % 2 === 0 ? a : b;
    if (scheduler.status(w) === 1 && atLock(scheduler, w)) scheduler.step(w, trace);
    takeTurns(scheduler, w, Infinity, trace);
    if (scheduler.status(a) !== 1 && scheduler.status(b) !== 1) return;
  }
  throw new Error("Neither worker can finish: they wait for each other's lock.");
}

/** Two ops on one lease whose process died: `order[0]` takes k steps, the other j, then both finish. */
async function runSchedule({ api, scheduler, install, ops, pids, real }, { order, k, j }) {
  const { store, home, dirs } = install;
  store.saveLease(install.stopped);
  const task = (op, i) => ({ op, dirs, home, leaseId: install.stopped.lease_id, parentId: install.parentId, pid: pids.runs[i] });
  const trace = [];
  const done = scheduler.start(...ops.map(task));
  const reached = takeTurns(scheduler, order[0], k, trace);
  const switched = takeTurns(scheduler, order[1], j, trace);
  runOut(scheduler, order, trace);
  const replies = await Promise.all(done);

  const up = (pid) => (real ? pids.isUp(pid) : Atomics.load(scheduler.ctrl, pid - 900000) === 1);
  const running = ops.flatMap((op, i) => (op === "resume" && replies[i].ok && up(pids.runs[i]) ? [pids.runs[i]] : []));
  const unexpected = replies.find((r) => !r.ok && !/is still running/.test(r.error));
  if (unexpected) throw new Error(`A schedule of ${ops.join(" and ")} failed: ${unexpected.error}`);
  const lease = store.getLease(install.stopped.lease_id);
  let broken = null;
  if (running.length > 1) broken = `Both resumes won (pids ${running.join(", ")}).`;
  else if (running.length === 1 && lease.state === "EXITED") broken = `The lease says EXITED while pid ${running[0]} runs the session.`;
  else if (running.length === 1) {
    if (!real) {
      world = { host: hostname(), ps: true, signalled: [], procs: { [running[0]]: { command: "node session.mjs", started: `start of ${running[0]}` } } };
    }
    try {
      // The session is running, so one more resume has to be refused.
      api.reopenLease(
        store,
        lease.lease_id,
        { account_id: "claude:c", cli: "claude", model_spec: {} },
        { tier: "medium", pid: pids.probe, worktree_path: home, grace_remaining: 2 },
      );
      broken = `The lease says ${lease.state} while pid ${running[0]} runs the session, so the next resume (pid ${pids.probe}) also won.`;
    } catch (err) {
      if (!/is still running/.test(err.message)) throw err;
    }
  }
  return { broken, trace, reached, switched, schedule: { order, k, j } };
}

function stoppedLease(api, scratch, name, deadPid) {
  const install = makeInstall(api, scratch, name);
  const parentId = install.lease({ pid: process.pid }).lease_id;
  const stopped = install.lease({ pid: deadPid, parent_lease_id: parentId });
  return { ...install, parentId, stopped };
}

async function searchSchedules(api, scratch) {
  installWorld();
  world = { host: hostname(), procs: {}, ps: true, signalled: [] };
  const findings = [];
  let count = 0;
  await Promise.all(
    Object.entries(RACES).map(async ([name, { ops }], at) => {
      const scheduler = new TwoWorkerScheduler(join(scratch, "model-worker.mjs"));
      const install = stoppedLease(api, scratch, `race-${at}`, DEAD);
      const setup = { api, scheduler, install, ops, pids: { runs: [FIRST, SECOND], probe: PROBE } };
      let worst = null;
      let deepest = 0;
      for (const order of [[1, 2], [2, 1]]) {
        for (let k = 0, more = true; more; k++) {
          for (let j = 1, inner = true; inner; j++) {
            const ran = await runSchedule(setup, { order, k, j });
            count++;
            if (ran.broken && (!worst || ran.trace.length < worst.trace.length)) worst = ran;
            inner = ran.switched && ran.reached;
            more = ran.reached;
          }
          deepest = Math.max(deepest, k);
        }
      }
      await scheduler.close();
      if (deepest < 5) throw new Error(`Drift detected: ${name} has only ${deepest} steps to interleave; check gatedFsPlugin.`);
      if (worst) {
        const label = (line) => line.replace(/^Worker (\d)/, (_, w) => `${ops[w - 1]} (worker ${w})`).replaceAll(install.stopped.lease_id, "<lease>").replaceAll(install.parentId, "<parent>");
        findings.push({
          rule: "OneProcessPerSession",
          detail: worst.broken,
          faults: [`race: ${name}`],
          steps: ["A child's session.mjs died, and its lease still says ACTIVE", ...worst.trace.filter((l) => !l.includes(".tmp)")).map(label), "One more reopenLease()"],
          ops,
          schedule: worst.schedule,
        });
      }
    }),
  );
  return { findings, count };
}

/** The same schedule on unmodified code: real `ps`, real signals, real processes. */
async function replayRace({ real }, scratch, { ops, schedule, faults }) {
  const name = `replay-${ops[0]}-${ops[1]}`;
  mkdirSync(join(scratch, name), { recursive: true });
  const script = join(scratch, name, "session.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const procs = Array.from({ length: 4 }, () => spawn(process.execPath, [script], { stdio: "ignore" }));
  const [dead, first, second, probe] = procs;
  const scheduler = new TwoWorkerScheduler(join(scratch, "real-worker.mjs"));
  try {
    await stop(dead);
    const isUp = (pid) => procs.some((p) => p.pid === pid && p.exitCode === null && p.signalCode === null);
    const install = stoppedLease(real, scratch, name, dead.pid);
    const pids = { runs: [first.pid, second.pid], probe: probe.pid, isUp };
    const { broken } = await runSchedule({ api: real, scheduler, install, ops, pids, real: true }, schedule);
    return { confirmed: Boolean(broken), summary: `${faults[0]}, unmodified code in two worker threads with live session.mjs processes: ${broken ?? "one process only"}` };
  } finally {
    await scheduler.close();
    for (const p of procs) p.kill("SIGKILL");
  }
}

// ---------------------------------------------------------------- 3. exit decisions

const TASK_ARGS = {
  headless: { claude: ["-p", "solve task"], agy: ["-p", "solve task"], grok: ["-p", "solve task"], opencode: ["run", "solve task"], codex: ["exec", "solve task"] },
  interactive: { claude: ["solve task"], agy: ["-i", "solve task"], grok: ["solve task"], opencode: ["--prompt", "solve task"], codex: ["solve task"] },
};

/** Every way the harness of a finished session can have ended, given to the live decision to go on. */
function checkExitDecisions(api, scratch) {
  installWorld();
  world = { host: hostname(), ps: true, procs: {}, signalled: [] };
  const { store, paths, lease } = makeInstall(api, scratch, "decisions");
  const parentId = lease({ pid: PARENT_PID }).lease_id;
  const now = Date.now();
  const failed = new Map();
  let count = 0;
  for (const cli of HARNESSES) {
    for (const [mode, argsOf] of Object.entries(TASK_ARGS)) {
      const task = api.readSessionTask(cli, argsOf[cli]);
      if (task.headless !== (mode === "headless")) throw new Error(`Drift detected: readSessionTask takes ${cli} ${argsOf[cli].join(" ")} for the other mode.`);
      for (const role of ["child", "root"]) {
        for (const state of ["ACTIVE", "DRAINING", "WRAPPING_UP", "ROLLING_OVER"]) {
          for (const handoff of role === "child" ? [false, true] : [false]) {
            const { lease_id: id } = lease({ cli, pid: PARENT_PID, parent_lease_id: role === "child" ? parentId : null });
            const handoffFile = store.handoffFilePath(id);
            if (handoff) {
              writeFileSync(handoffFile, "all done\n");
              const written = new Date(Date.now() + 60_000);
              utimesSync(handoffFile, written, written);
            }
            if (role === "child") {
              api.withAgentsStore(paths, (agents) =>
                agents.insertMessage({ root_lease_id: parentId, from_lease_id: id, to_lease_id: parentId, kind: "result", deliver: "hook", body: "done" }),
              );
            }
            const ended = store.updateLease(id, (l) => Object.assign(l, { state, turn_ended_at_ms: now, ...(role === "root" ? { finished: true } : {}) }));
            // The watch leaves a headless run whose turn has ended to exit by itself.
            const canBeStopped = mode === "interactive" && role === "root" && api.isRotationDue(ended, now + 10_000, handoffFile);
            for (const stopped of canBeStopped ? [false, true] : [false]) {
              count++;
              if (!api.hasMoreToDo(ended, stopped, task, store)) continue;
              const key = `finished ${role} in ${state}`;
              const how = `${mode}, ${stopped ? "stopped by the rollover watch as it sat idle" : "harness exited 0 by itself"}`;
              failed.set(key, (failed.get(key) ?? new Map()).set(how, [...(failed.get(key)?.get(how) ?? []), cli]));
            }
          }
        }
      }
    }
  }
  const findings = ["root", "child"].flatMap((role) => {
    const states = [...failed].filter(([key]) => key.includes(role));
    if (states.length === 0) return [];
    const ways = states.map(([key, how]) => `${key}: ${[...how].map(([way, clis]) => `${way} (${clis.join(", ")})`).join("; ")}`);
    return {
      rule: "FinishedSessionExits",
      detail: `hasMoreToDo says a finished session has more to do. ${ways.join(". ")}.`,
      faults: [`finished ${role} out of quota`],
      steps: [
        "A session's account reaches its ceiling",
        role === "root" ? "The agent finishes the task, says so with `hungry-agents handoff --done`, and ends its turn" : "The agent finishes the task and posts its result",
        "The harness exits 0, or the rollover watch stops it",
        "hasMoreToDo() is true, so moveSession() looks for another account",
      ],
    };
  });
  return { findings, count };
}

// ---------------------------------------------------------------- 4. replays on real processes

const ended = (proc) => proc.exitCode !== null || proc.signalCode !== null;
const exited = (proc) => (ended(proc) ? Promise.resolve() : new Promise((done) => proc.once("exit", done)));
async function stop(proc) {
  proc.kill("SIGKILL");
  await exited(proc);
}

async function until(what, check, timeoutMs = 20_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await delay(50)) {
    const found = check();
    if (found) return found;
  }
  throw new Error(`Replay timed out waiting for ${what}`);
}

function pidIsUp(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A fake harness that notes each run, then finishes its task or works until it is told to stop. */
const fakeHarness = ({ cli, dist, log, finishes, reports, staysOpen, ignoresTerm }) => `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
if (!process.env.HUNGRY_AGENTS_LEASE_ID || process.argv.includes("app-server")) process.exit(1);
const note = (what) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ what, pid: process.pid, lease: process.env.HUNGRY_AGENTS_LEASE_ID }) + "\\n");
process.on("SIGTERM", () => { note("SIGTERM"); if (!${Boolean(ignoresTerm)}) process.exit(0); });
note("run");
if (${Boolean(finishes)}) {
  const run = (bin, args) => execFileSync(process.execPath, [${JSON.stringify(dist)} + "/" + bin, ...args], { input: "{}", stdio: ["pipe", "ignore", "ignore"] });
  run("hook.mjs", ["--harness", ${JSON.stringify(cli)}, "--event", "PostToolUse"]);
  if (${Boolean(reports)}) run("cli.mjs", ["agents", "post", "--kind", "result", "--outcome", "succeeded", "--body", "done"]);
  // Code from before --done refuses it, and must then be caught moving on.
  else try { run("cli.mjs", ["handoff", "--done"]); } catch {}
  run("hook.mjs", ["--harness", ${JSON.stringify(cli)}, "--event", "Stop"]);
  note("finished");
}
// The limit is for a run whose cleanup never came.
if (!${Boolean(finishes)} || ${Boolean(staysOpen)}) setTimeout(() => {}, 90_000);
`;

let replays = 0;
/** A throwaway install with accounts, a parent lease and a fake harness, which starts real sessions. */
function makeReplay(api, scratch, { cli = "claude", used = [0.1], ...harness } = {}) {
  const install = makeInstall(api, scratch, `replay-${++replays}`);
  const { home, dirs, paths, store } = install;
  const dist = join(scratch, "dist");
  const bin = join(home, "bin");
  const log = join(home, "log.jsonl");
  mkdirSync(bin);
  writeFileSync(join(bin, cli), fakeHarness({ cli, dist, log, ...harness }), { mode: 0o755 });

  const config = api.createEmptyConfig();
  used.forEach((utilization, i) => {
    const spec = api.buildDefaultAccountSpec({ cli, name: "ab"[i], includedOnly: true, defaults: config.defaults, paths });
    spec.collector = "manual";
    if (spec.windows.length === 0) {
      spec.windows = [api.buildDefaultWindowSpec("5h", 5, config.defaults.rollover_watermark)];
      for (const model of Object.values(spec.models)) if (model) model.windows = ["5h"];
    }
    config.accounts.push(spec);
    store.recordAccountQuotes(
      spec.id,
      spec.windows.map((w) => ({ account_id: spec.id, window_id: w.id, probed_at_ms: Date.now(), utilization, resets_at_ms: Date.now() + 3 * 3_600_000, status: "ok", latency_ms: 1 })),
    );
  });
  api.saveConfig(config, paths);
  const parentId = install.lease({ account_id: `${cli}:a`, cli, pid: process.pid }).lease_id;
  const env = { HOME: home, USERPROFILE: home, TMPDIR: process.env.TMPDIR, ...dirs, PATH: [bin, "/usr/bin", "/bin"].join(delimiter) };
  const events = (what) =>
    (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []).map((l) => JSON.parse(l)).filter((e) => e.what === what);
  const procs = [];
  const run = (script, args, extra = {}) => {
    const proc = spawn(process.execPath, [join(dist, script), ...args], { cwd: home, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    proc.out = "";
    for (const stream of [proc.stdout, proc.stderr]) stream.on("data", (chunk) => (proc.out += chunk));
    procs.push(proc);
    return proc;
  };
  return {
    store,
    events,
    bin,
    run,
    startSession: (args, extra) => run("session.mjs", ["--cli", cli, "--", ...args], { HUNGRY_AGENTS_FORCE_ACCOUNT: `${cli}:a`, ...extra }),
    async startChild() {
      const at = events("run").length;
      const session = this.startSession(["solve task"], { HUNGRY_AGENTS_PARENT_LEASE_ID: parentId });
      const { lease, pid } = await until("a child session", () => events("run")[at]);
      return { session, leaseId: lease, harnessPid: pid };
    },
    async close(leaseId, extra) {
      const proc = run("cli.mjs", ["agents", "close", "--child", leaseId, "--force", "--json"], { HUNGRY_AGENTS_LEASE_ID: parentId, ...extra });
      await exited(proc);
      const json = /\{[\s\S]*\}/.exec(proc.out);
      if (!json) throw new Error(`agents close printed no result: ${proc.out}`);
      return JSON.parse(json[0]).closed.at(-1);
    },
    /** Ends what this replay started. Its sessions exit once their harness is gone. */
    async cleanUp() {
      for (const proc of procs) if (!ended(proc)) proc.kill("SIGTERM");
      for (const { pid } of events("run")) if (pidIsUp(pid)) process.kill(pid, "SIGKILL");
      await Promise.race([Promise.all(procs.map(exited)), delay(3_000)]);
      for (const proc of procs) proc.kill("SIGKILL");
    },
  };
}

/** Puts a running child in the state a fault leaves, and gives the environment later commands run in. */
const FAULTS = {
  async "session.mjs killed"(_, child) {
    await stop(child.session);
  },
  // Same record as after a rename: the lease has the name the machine had when it started.
  async "host renamed"({ store }, child) {
    store.updateLease(child.leaseId, (l) => (l.host = "name-before-rename.local"));
  },
  async "no usable ps"({ bin }) {
    return { PATH: bin };
  },
};

async function replayClose(real, scratch, fault) {
  const r = makeReplay(real, scratch);
  try {
    const child = await r.startChild();
    const env = await FAULTS[fault](r, child);
    const { stopped, detail } = await r.close(child.leaseId, env);
    await delay(500);
    const alive = pidIsUp(child.harnessPid);
    return { confirmed: stopped && alive, summary: `${fault}: \`agents close\` said stopped=${stopped} ("${detail}"); harness pid ${child.harnessPid} is ${alive ? "still running" : "gone"}` };
  } finally {
    await r.cleanUp();
  }
}

async function replayResume(real, scratch, fault) {
  const r = makeReplay(real, scratch);
  try {
    const child = await r.startChild();
    const env = await FAULTS[fault](r, child);
    const resume = r.run("cli.mjs", ["resume", child.leaseId], env);
    await until("the resume to start or be refused", () => r.events("run").length > 1 || ended(resume));
    const live = r.events("run").filter((e) => e.lease === child.leaseId && pidIsUp(e.pid));
    return { confirmed: live.length > 1, summary: `${fault}: after \`hungry-agents resume\`, ${live.length} live harness(es) run lease ${child.leaseId.slice(0, 8)} (pids ${live.map((e) => e.pid).join(", ")})` };
  } finally {
    await r.cleanUp();
  }
}

/** The reuse itself is written into the lease: a test cannot make the system hand out a given pid. */
async function replayReusedPid(real, scratch, recorded) {
  const r = makeReplay(real, scratch);
  try {
    const gone = await r.startChild();
    // `ps` gives start times to the second, and no system gives out a pid again that soon.
    await delay(1_100);
    const other = await r.startChild();
    await stop(gone.session);
    process.kill(gone.harnessPid, "SIGKILL");
    r.store.updateLease(gone.leaseId, (l) => Object.assign(l, { pid: other.session.pid, state: recorded }));
    const { stopped, detail } = await r.close(gone.leaseId);
    await delay(500);
    const spared = !ended(other.session) && r.events("SIGTERM").length === 0;
    const confirmed = recorded === "EXITED" ? !stopped : !spared;
    return {
      confirmed,
      summary: `dead child (lease ${recorded}) whose pid now belongs to session ${other.leaseId.slice(0, 8)}: close said stopped=${stopped} ("${detail}"); the other session was ${spared ? "left alone" : "sent SIGTERM and ended"}`,
    };
  } finally {
    await r.cleanUp();
  }
}

async function replayStubbornHarness(real, scratch) {
  const r = makeReplay(real, scratch, { ignoresTerm: true });
  try {
    const child = await r.startChild();
    const said = [await r.close(child.leaseId), await r.close(child.leaseId)].map((c) => c.stopped);
    const terms = r.events("SIGTERM").length;
    const alive = !ended(child.session) && pidIsUp(child.harnessPid);
    return { confirmed: alive, summary: `two closes said stopped=${said.join(", ")}; the harness ignored ${terms} SIGTERM; session.mjs is ${alive ? "still running" : "gone"}` };
  } finally {
    await r.cleanUp();
  }
}

async function replayFinishedRoot(real, scratch, { cli, mode, staysOpen = false, spare = false }) {
  const r = makeReplay(real, scratch, { cli, finishes: true, staysOpen, used: spare ? [0.91, 0.1] : [0.91] });
  try {
    const session = r.startSession(TASK_ARGS[mode][cli]);
    await until(`${cli} to finish`, () => r.events("finished").length > 0);
    const wentOn = () => (spare ? r.events("run").length > 1 : /checking again in/.test(session.out));
    await until("the session to exit or go on", () => ended(session) || wentOn());
    if (!spare) await delay(1_000);
    const confirmed = wentOn() && (spare || !ended(session));
    const how = `${cli} ${mode}${staysOpen ? ", left at its prompt" : ", exited 0"}`;
    const waiting = /no quota available, [^\n]*/.exec(session.out)?.[0];
    const outcome = spare ? `started ${r.events("run").length} runs of a finished task` : `still running: "${waiting}"`;
    return { confirmed, summary: `${how}: session.mjs ${confirmed ? outcome : `exited ${session.exitCode}`}` };
  } finally {
    await r.cleanUp();
  }
}

async function replayReportedChild(real, scratch) {
  const r = makeReplay(real, scratch, { finishes: true, reports: true, used: [0.91] });
  try {
    const { session } = await r.startChild();
    await Promise.race([exited(session), delay(15_000)]);
    return { confirmed: session.exitCode !== 0, summary: `claude interactive child, reported, exited 0: session.mjs ${ended(session) ? `exited ${session.exitCode}` : "is still running"}` };
  } finally {
    await r.cleanUp();
  }
}

const FINISHED_ROOTS = [
  ...HARNESSES.map((cli) => ({ cli, mode: "headless" })),
  { cli: "claude", mode: "interactive" },
  { cli: "claude", mode: "interactive", staysOpen: true },
  { cli: "claude", mode: "headless", spare: true },
];

/** The replays that settle a finding, as functions to run. */
function replaysFor(apis, scratch, { rule, faults, ops, schedule }) {
  const { real } = apis;
  const fault = faults.join(" + ");
  if (ops) return [() => replayRace(apis, scratch, { ops, schedule, faults })];
  if (fault === "finished root out of quota") return FINISHED_ROOTS.map((c) => () => replayFinishedRoot(real, scratch, c));
  if (fault === "finished child out of quota") return [() => replayReportedChild(real, scratch)];
  if (fault === "harness ignores SIGTERM") return [() => replayStubbornHarness(real, scratch)];
  if (faults.includes("pid reused by a session") && rule !== "OneProcessPerSession") return [() => replayReusedPid(real, scratch, rule === "CloseReportsStop" ? "EXITED" : "ACTIVE")];
  if (FAULTS[fault]) return [() => (rule === "OneProcessPerSession" ? replayResume : replayClose)(real, scratch, fault)];
  return [];
}

/** Also replayed when the model finds nothing wrong with them, to show that real code agrees. */
const CONTRASTS = [
  { rule: "FinishedSessionExits", faults: ["finished root out of quota"] },
  { rule: "FinishedSessionExits", faults: ["finished child out of quota"] },
  { rule: "FinishedSessionExits", faults: ["harness ignores SIGTERM"] },
  { rule: "CloseReportsStop", faults: ["pid reused by a session"] },
  { rule: "CloseSparesOthers", faults: ["pid reused by a session"] },
  ...Object.keys(FAULTS).flatMap((fault) => ["CloseReportsStop", "OneProcessPerSession"].map((rule) => ({ rule, faults: [fault] }))),
];

/** Runs `jobs` a few at a time, so that replays do not slow each other into timeouts. */
async function runJobs(jobs, width = 6) {
  const queue = [...jobs];
  await Promise.all(Array.from({ length: width }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) await job();
  }));
}

// ---------------------------------------------------------------- report

function readOptions() {
  try {
    const { values } = parseArgs({ options: { rule: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
    if (values.rule && !RULES[values.rule]) throw new Error(`Unknown --rule "${values.rule}". Choose one of: ${Object.keys(RULES).join(", ")}`);
    return values;
  } catch (err) {
    console.error(`${err.message}\n\n${HELP}`);
    process.exit(2);
  }
}

function printReport({ rules, bounds, elapsed_ms }) {
  console.log(
    `Session exit, close and resume verification (${bounds.lifecycle_states} lifecycle states, ${bounds.lifecycle_transitions} transitions to depth ${DEPTH}, ` +
      `${bounds.schedules} two-worker schedules, ${bounds.exit_decisions} exit decisions in ${elapsed_ms}ms)\n`,
  );
  for (const { rule, ok, property, harm, findings } of rules) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${rule}\n  Property: ${property}`);
    if (!ok) console.log(`  Harm:     ${harm}`);
    findings.forEach((f, i) => {
      console.log(`  Finding ${i + 1} [${f.faults.join(" + ")}]: ${f.detail}`);
      f.steps.forEach((step, at) => console.log(`    ${at + 1}. ${step}`));
      for (const { confirmed, summary } of f.replays) console.log(`    Replay: ${confirmed ? "CONFIRMED ON REAL CODE" : "NOT CONFIRMED"}: ${summary}`);
      if (f.replays.length === 0) console.log("    Replay: none written for this case; replay it before calling it a bug.");
    });
    console.log("");
  }
}

async function main() {
  const options = readOptions();
  if (options.help) return console.log(HELP);
  const startedAt = Date.now();
  const scratch = makeScratchRoot("ha-verify-exit-");
  const apis = await compile(scratch);
  const wanted = (f) => !options.rule || f.rule === options.rule;

  const decisions = checkExitDecisions(apis.model, scratch);
  const lifecycles = await searchLifecycles(apis.model, scratch);
  const schedules = await searchSchedules(apis.model, scratch);
  const findings = [...decisions.findings, ...lifecycles.findings, ...schedules.findings].filter(wanted).map((f) => ({ ...f, replays: [] }));
  const jobs = findings.flatMap((f) => replaysFor(apis, scratch, f).map((replay) => async () => f.replays.push(await replay())));
  for (const contrast of CONTRASTS.filter(wanted)) {
    if (findings.some((f) => f.rule === contrast.rule && contrast.faults.every((fault) => f.faults.includes(fault)))) continue;
    for (const replay of replaysFor(apis, scratch, contrast)) {
      jobs.push(async () => {
        const outcome = await replay();
        if (outcome.confirmed) findings.push({ ...contrast, detail: "The model finds nothing wrong here, and real code breaks the rule.", steps: [], replays: [outcome] });
      });
    }
  }
  await runJobs(jobs);

  const rules = Object.entries(RULES)
    .filter(([rule]) => wanted({ rule }))
    .map(([rule, docs]) => {
      const own = findings.filter((f) => f.rule === rule && !(f.settledByReplay && f.replays.length > 0 && f.replays.every((r) => !r.confirmed)));
      return { rule, ok: own.length === 0, ...docs, findings: own };
    });
  const bounds = {
    lifecycle_depth: DEPTH,
    lifecycle_states: lifecycles.stats.states,
    lifecycle_transitions: lifecycles.stats.transitions,
    schedules: schedules.count,
    exit_decisions: decisions.count,
  };
  const report = { ok: rules.every((r) => r.ok), elapsed_ms: Date.now() - startedAt, bounds, rules };
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
