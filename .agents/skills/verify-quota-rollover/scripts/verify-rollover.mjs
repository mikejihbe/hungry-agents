#!/usr/bin/env node
/**
 * Formal verification harness for Hungry Agents:
 *   - Quota rollover lifecycle (CeilingGate, RolloverContinuity, StateNoticeDelivery)
 *   - File locks & atomic store updates (LockMutualExclusion)
 *   - Paid-overflow attribution & budget cap (PaidOverageAccounting)
 *
 * 1. Bundles live TypeScript modules in `src/` via esbuild into `os.tmpdir()` so
 *    uncommitted edits in `src/` are checked immediately without touching `dist/`.
 * 2. Explores reachable event and syscall orderings (BFS state-space exploration
 *    plus deterministic 2-worker SharedArrayBuffer `node:fs` syscall schedules).
 * 3. Checks continuous quota, pricing, ledger, and shell-filter inputs via fast-check.
 * 4. Replays counterexamples against unmodified entrypoints and real worker threads.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import * as esbuild from "esbuild";
import * as fc from "fast-check";

// Strip any outer managed-session variables so running inside a Hungry Agents
// session never leaks into or mutates the caller's live lease or state dir.
for (const key of Object.keys(process.env)) {
  if (/^(HUNGRY_AGENTS|REX)_|^(CLAUDE_CONFIG_DIR|GROK_HOME|CODEX_HOME)$/.test(key)) {
    delete process.env[key];
  }
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "../../../..");
const RULES = [
  "CeilingGate",
  "RolloverContinuity",
  "StateNoticeDelivery",
  "LockMutualExclusion",
  "PaidOverageAccounting",
];

const RULE_DOCS = {
  CeilingGate: {
    property:
      "Once a session reaches WRAPPING_UP or ROLLING_OVER, non-wrap-up tools are always denied, quota state never steps backward within an account stint, and after wrap_up_grace_calls wrap-up tools (or at hard_abort_watermark) every tool call is denied.",
    harm:
      "An agent at or past its 90% rollover ceiling keeps running arbitrary commands and burns into paid overage or hard provider rate limits instead of wrapping up.",
  },
  RolloverContinuity: {
    property:
      "An unfinished session whose harness exits after WRAPPING_UP, ROLLING_OVER, move_requested, or a DRAINING handoff always rotates to another account (or exits EXIT_QUOTA_ROLLOVER = 75 when none can run it), never exiting 0 as completed; a child with a current result and no move request never rotates.",
    harm:
      "Unattended `hungry-agents dispatch` runs and headless child sessions silently exit 0 (`ok: true`) mid-task after obeying the 85% drain prompt to write a handoff and end their turn, abandoning unfinished work while reporting success.",
  },
  StateNoticeDelivery: {
    property:
      "A lease's `notified_state` marks a quota warning state (DRAINING, WRAPPING_UP, or ROLLING_OVER) only when a hook event actually delivers or queues that state's notice to the harness model.",
    harm:
      "When a session crosses a quota threshold on an event whose harness drops notices, `notified_state` suppresses the warning on the next turn so the model never learns why its tools are restricted.",
  },
  LockMutualExclusion: {
    property:
      "At most one live writer executes inside `underLock(path, action)` at any moment—including when concurrent waiters reclaim an abandoned stale `.lock` file—and concurrent `updateLease` and `updateQuotaFile` calls never drop a committed write. Of two concurrent `reopenLease` calls on one stopped lease, exactly one wins: the other is refused because the session is running again.",
    harm:
      "Two waiting hooks or sessions that reclaim the same stale `.lock` file unlink each other's freshly acquired lock and enter the critical section together, silently overwriting committed quota readings, 429 backoff counts, or lease updates. Two resumes that both win run one session in two processes, which work in the same tree and answer the same parent.",
  },
  PaidOverageAccounting: {
    property:
      "Every completed transcript message while an account with `max_overage_usd` is in overage-spend state is billed once and never dropped—across multi-message turns and concurrent sessions on the same account—and once attributed spend reaches `max_overage_usd`, `selectAccount` stops routing paid fallback and `evaluateHookEvent` transitions the lease to `ROLLING_OVER`.",
    harm:
      "Skipped non-final transcript messages or unlocked concurrent `recordOverageTurnUsd` writes permanently drop paid API spend from `overage/<account>.json`, letting unattended sessions spend money past `--max-overage`.",
  },
};

const HELP = `Usage: node --disable-warning=ExperimentalWarning .agents/skills/verify-quota-rollover/scripts/verify-rollover.mjs [options]

Formally verifies Hungry Agents quota rollover, file-lock mutual exclusion, and
paid-overflow accounting against live src/ code, with deterministic multi-thread
syscall schedules, BFS state exploration, fast-check properties, and live replays.

Options:
  --rule <name>   Check only one rule (${RULES.join(" | ")})
  --runs <n>      fast-check runs per input property (default: 300)
  --seed <n>      fast-check PRNG seed (default: 424242)
  --json          Emit machine-readable JSON report
  --help, -h      Show this help and exit 0

Exit codes:
  0  Every checked rule passed
  1  At least one rule failed (counterexample reported)
  2  Invalid CLI argument or live src/ bundle drift`;

export function makeScratchRoot(prefix = "ha-verify-rollover-") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  process.on("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort temp cleanup on exit.
    }
  });
  return dir;
}

export const ESBUILD_OPTIONS = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  absWorkingDir: REPO_ROOT,
  external: ["node:*", "node-pty"],
  logLevel: "silent",
};

/**
 * Intercepts `node:fs` imports inside `files.ts`, `file-lock.ts`, `fs-store.ts`,
 * `ledger.ts`, and `attribution.ts` so the main-thread schedule explorer can step two worker
 * threads deterministically across exact filesystem syscall boundaries.
 */
export const gatedFsPlugin = {
  name: "gated-fs-for-concurrency-schedules",
  setup(build) {
    build.onResolve({ filter: /^node:fs$/ }, (args) => {
      if (/src[/\\](files|state[/\\](file-lock|fs-store)|overage[/\\](ledger|attribution))\.ts$/.test(args.importer)) {
        return { path: "ha-gated-fs", namespace: "gated-fs" };
      }
      return null;
    });
    build.onLoad({ filter: /^ha-gated-fs$/, namespace: "gated-fs" }, () => ({
      loader: "js",
      contents: `
        import * as realFs from "node:fs";
        const gate = (op, target) => {
          if (typeof globalThis.__haSyscallGate === "function") {
            globalThis.__haSyscallGate(op, String(target ?? ""));
          }
        };
        export const chmodSync = realFs.chmodSync;
        export const closeSync = realFs.closeSync;
        export const existsSync = realFs.existsSync;
        export const lstatSync = realFs.lstatSync;
        export const mkdirSync = realFs.mkdirSync;
        export const readdirSync = realFs.readdirSync;
        export const realpathSync = realFs.realpathSync;
        export const utimesSync = realFs.utimesSync;
        export const writeSync = realFs.writeSync;
        export function openSync(path, flags, mode) {
          gate("openSync", path);
          return realFs.openSync(path, flags, mode);
        }
        export function statSync(path, options) {
          gate("statSync", path);
          return realFs.statSync(path, options);
        }
        export function rmSync(path, options) {
          gate("rmSync", path);
          return realFs.rmSync(path, options);
        }
        export function renameSync(from, to) {
          gate("renameSync", to);
          return realFs.renameSync(from, to);
        }
        export function readFileSync(path, options) {
          gate("readFileSync", path);
          return realFs.readFileSync(path, options);
        }
        export function writeFileSync(path, data, options) {
          gate("writeFileSync", path);
          return realFs.writeFileSync(path, data, options);
        }
      `,
    }));
  },
};

/** Start of a worker for `TwoWorkerScheduler`: pauses at each gated syscall, and runs each task `serveTasks` is given. */
export const GATED_WORKER_PRELUDE = `
import { basename } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const { workerId, sab } = workerData;
// Int32 slots per worker (stride 4):
//   [base + 0]: turn (0 = wait, 1 = step once, -1 = run free)
//   [base + 1]: status (0 = running, 1 = paused at gate, 2 = done, 3 = error)
// Shared counters:
//   [8]: active writers currently inside critical section
//   [9]: maximum concurrent writers observed inside critical section
const ctrl = new Int32Array(sab, 0, 16);
const textBuf = new Uint8Array(sab, 64, 512);
const base = (workerId - 1) * 4;
const textSliceOffset = (workerId - 1) * 256;
const encoder = new TextEncoder();
let gatingEnabled = false;

function writeLabel(label) {
  const bytes = encoder.encode(label.slice(0, 240));
  textBuf.fill(0, textSliceOffset, textSliceOffset + 256);
  textBuf.set(bytes, textSliceOffset);
}

function pauseAtGate(op, rawPath) {
  if (!gatingEnabled) return;
  if (Atomics.load(ctrl, base) === -1) return;
  const short = rawPath ? basename(rawPath) : "";
  // Skip gating internal temp-dir creation (mkdirSync isn't wrapped; ignore non-state reads like pricing fallback).
  if (short && !short.endsWith(".json") && !short.endsWith(".lock") && !short.endsWith(".tmp") && op !== "critical_section") {
    return;
  }
  writeLabel(short ? \`\${op}(\${short})\` : op);
  Atomics.store(ctrl, base + 1, 1);
  Atomics.notify(ctrl, base + 1);
  for (;;) {
    const turn = Atomics.load(ctrl, base);
    if (turn === 1 || turn === -1) break;
    Atomics.wait(ctrl, base, turn, 50);
  }
  if (Atomics.load(ctrl, base) === 1) {
    Atomics.store(ctrl, base, 0);
  }
}

globalThis.__haSyscallGate = pauseAtGate;

function serveTasks(run) {
  parentPort.on("message", async (task) => {
    Atomics.store(ctrl, base, 0);
    Atomics.store(ctrl, base + 1, 0);
    gatingEnabled = true;
    let reply;
    try {
      reply = { ok: true, result: await run(task) };
    } catch (err) {
      reply = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    gatingEnabled = false;
    writeLabel(reply.ok ? "DONE" : reply.error);
    Atomics.store(ctrl, base + 1, reply.ok ? 2 : 3);
    Atomics.notify(ctrl, base + 1);
    parentPort.postMessage(reply);
  });
}
`;

/** Bundles the unmodified entrypoints that replays run. */
export async function buildDist(distDir) {
  mkdirSync(distDir, { recursive: true });
  await Promise.all([
    esbuild.build({
      ...ESBUILD_OPTIONS,
      outdir: distDir,
      outExtension: { ".js": ".mjs" },
      banner: { js: "#!/usr/bin/env node" },
      entryPoints: {
        cli: "src/cli/main.ts",
        session: "src/launch/session-entry.ts",
        hook: "src/hooks/hook-entry.ts",
      },
    }),
    esbuild.build({
      ...ESBUILD_OPTIONS,
      outdir: distDir,
      outExtension: { ".js": ".mjs" },
      entryPoints: { "opencode-plugin": "src/hooks/opencode-plugin.ts" },
    }),
  ]);
  for (const bin of ["cli", "session", "hook"]) {
    chmodSync(join(distDir, `${bin}.mjs`), 0o755);
  }
}

/**
 * Bundles the covered `src/` modules into:
 * - `scratchDir/harness-api.mjs` (in-process live `src/` functions)
 * - `scratchDir/gated-worker.mjs` (worker-thread runner whose `node:fs` calls in
 *   `files.ts`, `file-lock.ts`, `fs-store.ts`, `ledger.ts`, and `attribution.ts` yield to a
 *   SharedArrayBuffer deterministic schedule controller)
 * - `scratchDir/dist/` (`cli.mjs`, `session.mjs`, `hook.mjs`, `opencode-plugin.mjs`)
 */
async function compileLiveRepo(scratchDir) {
  const distDir = join(scratchDir, "dist");

  const sessionEntryPath = join(REPO_ROOT, "src/launch/session-entry.ts");
  const sessionSource = readFileSync(sessionEntryPath, "utf8");
  if (!sessionSource.includes("function hasMoreToDo(") || !sessionSource.includes("runSession().catch(")) {
    throw new Error(
      "Drift detected in src/launch/session-entry.ts: expected `function hasMoreToDo(` and `runSession().catch(`. " +
        "Update .agents/skills/verify-quota-rollover/scripts/verify-rollover.mjs to match the refactored entrypoint.",
    );
  }

  const inspectSessionPlugin = {
    name: "expose-session-entry-predicates",
    setup(build) {
      build.onLoad({ filter: /src[/\\]launch[/\\]session-entry\.ts$/ }, () => ({
        loader: "ts",
        resolveDir: dirname(sessionEntryPath),
        contents: sessionSource.replace(
          "runSession().catch(",
          "export { hasMoreToDo }; if (false) runSession().catch(",
        ),
      }));
    },
  };

  const apiOut = join(scratchDir, "harness-api.mjs");
  const workerOut = join(scratchDir, "gated-worker.mjs");

  await Promise.all([
    esbuild.build({
      ...ESBUILD_OPTIONS,
      outfile: apiOut,
      plugins: [inspectSessionPlugin],
      stdin: {
        loader: "ts",
        resolveDir: REPO_ROOT,
        contents: `
          export { buildDefaultAccountSpec, buildDefaultWindowSpec } from "./src/config/mutate.ts";
          export { createEmptyConfig, saveConfig } from "./src/config/schema.ts";
          export { ensureFallbackHandoffOnExit, writeExplicitHandoff } from "./src/handoff/fallback.ts";
          export { renderHookOutcome } from "./src/hooks/adapters.ts";
          export { runManagedHookPipeline } from "./src/hooks/managed-pipeline.ts";
          export { readSessionTask } from "./src/session/launch-request.ts";
          export { hasMoreToDo } from "./src/launch/session-entry.ts";
          export { runAgentsPost, runAgentsSend } from "./src/orchestration/agents-cli.ts";
          export { withAgentsStore } from "./src/orchestration/db.ts";
          export { accountMaxOverageUsd } from "./src/overage/account.ts";
          export { attributeOverageTurn } from "./src/overage/attribution.ts";
          export { isOverageSpendState } from "./src/overage/classify.ts";
          export { loadOverageLedger, recordOverageTurnUsd } from "./src/overage/ledger.ts";
          export { readUsageFromTranscriptSync } from "./src/overage/transcript.ts";
          export { resolveHungryPaths, toSafeFileSlug } from "./src/paths.ts";
          export { costUsdForUsage, invalidatePricingCatalogCache } from "./src/pricing/catalog.ts";
          export { evaluateAccountQuota } from "./src/scheduler/account-quota-view.js";
          export { selectAccount } from "./src/scheduler/engine.ts";
          export { StoreEvaluationContext } from "./src/scheduler/evaluation-context.js";
          export { evaluateHookEvent } from "./src/scheduler/rollover-engine.ts";
          export {
            computeOverageDollarThresholds,
            computeWindowThresholds,
            decidePreToolUseVerdict,
            isQuotaSpent,
            resolveLeaseStateTransition,
            wrapUpShellObjection,
          } from "./src/scheduler/rollover-policy.ts";
          export {
            EXIT_QUOTA_ROLLOVER,
            hasFreshHandoff,
            hasReported,
            isRotationDue,
            leaveAccount,
            moveLease,
          } from "./src/session/rotation.ts";
          export { underLock } from "./src/state/file-lock.ts";
          export { FsStateStore } from "./src/state/fs-store.ts";
        `,
      },
    }),
    esbuild.build({
      ...ESBUILD_OPTIONS,
      outfile: workerOut,
      plugins: [gatedFsPlugin],
      stdin: {
        loader: "ts",
        resolveDir: REPO_ROOT,
        contents: `
          ${GATED_WORKER_PRELUDE}
          import { buildDefaultAccountSpec } from "./src/config/mutate.ts";
          import { createEmptyConfig } from "./src/config/schema.ts";
          import { attributeOverageTurn } from "./src/overage/attribution.ts";
          import { recordOverageTurnUsd } from "./src/overage/ledger.ts";
          import { resolveHungryPaths } from "./src/paths.ts";
          import { reopenLease } from "./src/session/rotation.ts";
          import { underLock } from "./src/state/file-lock.ts";
          import { FsStateStore } from "./src/state/fs-store.ts";

          serveTasks((task) => {
            let result = null;
            if (task.kind === "under_lock_increment") {
              result = underLock(task.targetFile, () => {
                const nowIn = Atomics.add(ctrl, 8, 1) + 1;
                for (;;) {
                  const prevMax = Atomics.load(ctrl, 9);
                  if (nowIn <= prevMax || Atomics.compareExchange(ctrl, 9, prevMax, nowIn) === prevMax) break;
                }
                pauseAtGate("critical_section", task.targetFile);
                const store = new FsStateStore(resolveHungryPaths(task.envDirs, process.platform, task.workDir));
                const cur = store.getAccountQuotaFile("claude:a")?.rate_limit?.consecutive_429s ?? 0;
                Atomics.sub(ctrl, 8, 1);
                return cur;
              });
            } else if (task.kind === "quota_rate_limit") {
              const paths = resolveHungryPaths(task.envDirs, process.platform, task.workDir);
              const store = new FsStateStore(paths);
              result = store.recordAccountRateLimit(task.accountId, { now_ms: task.nowMs });
            } else if (task.kind === "update_lease_field") {
              const paths = resolveHungryPaths(task.envDirs, process.platform, task.workDir);
              const store = new FsStateStore(paths);
              if (task.op === "move") {
                result = store.updateLease(task.leaseId, (l) => {
                  l.move_requested = true;
                });
              } else {
                result = store.recordOptimisticTurnOnLease({
                  lease_id: task.leaseId,
                  window_ids: ["5h"],
                  delta_utilization: 0.01,
                  est_tokens: task.tokens,
                  now_ms: task.nowMs,
                });
              }
            } else if (task.kind === "reopen_lease") {
              const paths = resolveHungryPaths(task.envDirs, process.platform, task.workDir);
              const store = new FsStateStore(paths);
              result = reopenLease(
                store,
                task.leaseId,
                { account_id: task.accountId, cli: "claude", model_spec: {} },
                { tier: "medium", pid: task.pid, worktree_path: task.workDir, grace_remaining: 2 },
              );
            } else if (task.kind === "record_overage_usd") {
              const paths = resolveHungryPaths(task.envDirs, process.platform, task.workDir);
              result = recordOverageTurnUsd({
                paths,
                accountId: task.accountId,
                messageId: task.messageId,
                usd: task.usd,
                nowMs: task.nowMs,
              });
            } else if (task.kind === "attribute_overage_turn") {
              const paths = resolveHungryPaths(task.envDirs, process.platform, task.workDir);
              const store = new FsStateStore(paths);
              const cfg = createEmptyConfig();
              const account = Object.assign(
                buildDefaultAccountSpec({ cli: "claude", name: "paid", defaults: cfg.defaults, paths }),
                { max_overage_usd: 25 },
              );
              const lease = store.getLease(task.leaseId);
              result = attributeOverageTurn({
                paths,
                store,
                account,
                lease,
                quotaView: {
                  windows: [],
                  inOverageSpendState: true,
                  probeFailClosed: false,
                  rateLimit: null,
                  quotaExhaustedUntilMs: null,
                },
                transcriptPath: task.transcriptPath,
                nowMs: task.nowMs,
              });
            }
            return result;
          });
        `,
      },
    }),
    buildDist(distDir),
  ]);

  const api = await import(pathToFileURL(apiOut).href);
  return { api, distDir, workerOut };
}

/**
 * Deterministic 2-worker schedule controller over `gated-worker.mjs`.
 * Drives exact syscall interleavings between two real OS worker threads with
 * zero sleeps or timing guesswork.
 */
export class TwoWorkerScheduler {
  constructor(workerOut) {
    this.sab = new SharedArrayBuffer(64 + 512);
    this.ctrl = new Int32Array(this.sab, 0, 16);
    this.textBuf = new Uint8Array(this.sab, 64, 512);
    this.decoder = new TextDecoder();
    this.workers = [1, 2].map((workerId) => new Worker(workerOut, { workerData: { workerId, sab: this.sab } }));
  }

  base(w) {
    return (w - 1) * 4;
  }

  label(w) {
    const start = (w - 1) * 256;
    const sub = this.textBuf.subarray(start, start + 256);
    const zero = sub.indexOf(0);
    return this.decoder.decode(sub.subarray(0, zero === -1 ? 256 : zero));
  }

  status(w) {
    return Atomics.load(this.ctrl, this.base(w) + 1);
  }

  waitUntilSettled(w, timeoutMs = 3_000) {
    const slot = this.base(w) + 1;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const s = Atomics.load(this.ctrl, slot);
      if (s !== 0) return s;
      const remain = deadline - Date.now();
      if (remain <= 0) throw new Error(`Worker ${w} timed out waiting for syscall gate`);
      Atomics.wait(this.ctrl, slot, 0, Math.min(50, remain));
    }
  }

  start(task1, task2) {
    this.ctrl.fill(0);
    this.textBuf.fill(0);
    const donePromises = [task1, task2].map(
      (task, idx) =>
        new Promise((resolveMsg) => {
          this.workers[idx].once("message", resolveMsg);
          this.workers[idx].postMessage(task);
        }),
    );
    this.waitUntilSettled(1);
    this.waitUntilSettled(2);
    return donePromises;
  }

  /** Executes the gate step Worker `w` is currently paused on and advances to its next gate. */
  step(w, trace) {
    const s = this.status(w);
    if (s === 2 || s === 3) return s;
    const executed = this.label(w);
    if (trace) trace.push(`Worker ${w}: ${executed}`);
    const b = this.base(w);
    Atomics.store(this.ctrl, b + 1, 0);
    Atomics.store(this.ctrl, b, 1);
    Atomics.notify(this.ctrl, b);
    return this.waitUntilSettled(w);
  }

  /** Steps Worker `w` until its next pending gate matches `predicate(label)` (or finishes). */
  stepUntilNextIs(w, predicate, trace, maxSteps = 40) {
    for (let i = 0; i < maxSteps; i++) {
      const s = this.status(w);
      if (s !== 1) return s;
      if (predicate(this.label(w))) return s;
      this.step(w, trace);
    }
    throw new Error(`Worker ${w} did not reach expected gate within ${maxSteps} steps (at ${this.label(w)})`);
  }

  /** Steps Worker `w` up to a gate it must reach. Running past it would leave the schedule checking nothing. */
  pauseBefore(w, predicate, trace) {
    if (this.stepUntilNextIs(w, predicate, trace) === 1) return;
    throw new Error(
      `Drift detected: Worker ${w} finished (${this.label(w)}) without the syscall this schedule pauses before. ` +
        "Check that gatedFsPlugin covers every src/ file that does this I/O.",
    );
  }

  /** Lets Worker `w` run through all remaining gates while recording every step into `trace`. */
  drain(w, trace, maxSteps = 80) {
    for (let i = 0; i < maxSteps; i++) {
      const s = this.status(w);
      if (s !== 1) return s;
      this.step(w, trace);
    }
    // Fall back to unthrottled completion if spinning.
    const b = this.base(w);
    Atomics.store(this.ctrl, b + 1, 0);
    Atomics.store(this.ctrl, b, -1);
    Atomics.notify(this.ctrl, b);
    return this.waitUntilSettled(w);
  }

  maxConcurrent() {
    return Atomics.load(this.ctrl, 9);
  }

  async close() {
    await Promise.all(this.workers.map((w) => w.terminate()));
  }
}

function makeSandboxEnv(api, rootDir, subName) {
  const workDir = join(rootDir, subName);
  mkdirSync(workDir, { recursive: true });
  const envDirs = {
    USERPROFILE: workDir,
    APPDATA: join(workDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(workDir, "AppData", "Local"),
    HUNGRY_AGENTS_CONFIG_DIR: join(workDir, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(workDir, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(workDir, "state"),
  };
  const paths = api.resolveHungryPaths(envDirs, process.platform, workDir);
  const store = new api.FsStateStore(paths);
  return { workDir, envDirs, paths, store };
}

/** A live process to resume as: `liveProcess` finds it by its pid and the time it started. */
function startSessionStandIn(dir) {
  const script = join(dir, "session.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");
  return spawn(process.execPath, [script], { stdio: "ignore" });
}

/** Schedule 3. Returns the failure, or null when one resume wins and the other is refused. */
async function verifyOneResumeWins(api, scheduler, scratchDir, secondArrives) {
  const atClaim = secondArrives === "before the first's claim";
  const s = makeSandboxEnv(api, scratchDir, `lock-resume-${atClaim ? "claim" : "move"}`);
  const resumers = [1, 2].map(() => startSessionStandIn(s.workDir));
  const [pid1, pid2] = resumers.map((p) => p.pid);
  try {
    const { lease_id: leaseId } = s.store.createLease({
      account_id: "claude:a",
      cli: "claude",
      tier: "medium",
      pid: pid1,
      worktree_path: s.workDir,
      grace_remaining: 2,
    });
    s.store.updateLease(leaseId, (l) => Object.assign(l, { state: "EXITED", ended_at_ms: Date.now() }));
    const leaseFile = `${leaseId}.json`;
    const nextIsClaim = (lbl) => lbl === `openSync(${leaseFile}.lock)`;
    const trace = [`Start Worker 1 (reopenLease as pid ${pid1}) and Worker 2 (reopenLease as pid ${pid2}) on one stopped lease`];
    const task = (pid, accountId) => ({ kind: "reopen_lease", envDirs: s.envDirs, workDir: s.workDir, leaseId, pid, accountId });
    const done = scheduler.start(task(pid1, "claude:b"), task(pid2, "claude:c"));

    scheduler.pauseBefore(1, nextIsClaim, trace);
    // Worker 2 has seen the lease stopped too, and only the compare under the lock can tell it otherwise.
    if (atClaim) scheduler.pauseBefore(2, nextIsClaim, trace);
    else {
      scheduler.step(1, trace);
      scheduler.pauseBefore(1, nextIsClaim, trace);
    }
    scheduler.drain(atClaim ? 1 : 2, trace);
    scheduler.drain(atClaim ? 2 : 1, trace);
    const [first, second] = await Promise.all(done);

    const lease = s.store.getLease(leaseId);
    const refused = !second.ok && /is still running/.test(second.error);
    if (first.ok && refused && lease.pid === pid1 && lease.account_id === "claude:b" && lease.state === "ACTIVE") return null;
    const outcome = (res) => (res.ok ? "won" : `failed: ${res.error}`);
    return {
      rule: "LockMutualExclusion",
      detail:
        `Two reopenLease calls on one stopped lease, the second arriving ${secondArrives}: first ${outcome(first)}; ` +
        `second ${outcome(second)}; lease is ${lease.state} on ${lease.account_id} with pid ${lease.pid} (first is pid ${pid1}).`,
      trace,
      replay: "CONFIRMED ON REAL WORKER THREADS: real reopenLease, with two live session processes, did not let exactly the first resume win.",
      replayConfirmed: true,
    };
  } finally {
    for (const p of resumers) p.kill("SIGKILL");
  }
}

/**
 * Verifies `LockMutualExclusion` across deterministic 2-worker syscall schedules:
 *   1. Fresh lock contention on `updateQuotaFile` (`recordAccountRateLimit`)
 *   2. Optimistic read-before-lock CAS conflict on `updateLease`
 *   3. Two concurrent `reopenLease` calls on one stopped lease, with the second
 *      arriving before the first's claim, and between its claim and its move
 *   4. Stale `.lock` reclamation race (> LOCK_STALE_MS) on `underLock` and `updateQuotaFile`
 */
async function verifyFileLocks(api, workerOut, scratchDir) {
  const scheduler = new TwoWorkerScheduler(workerOut);
  let schedulesChecked = 0;
  try {
    // Schedule 1: Contended fresh lock on `recordAccountRateLimit` preserves both increments.
    {
      schedulesChecked++;
      const s = makeSandboxEnv(api, scratchDir, "lock-fresh-quota");
      const trace = ["Start Worker 1 and Worker 2 calling store.recordAccountRateLimit(\"claude:a\")"];
      const done = scheduler.start(
        { kind: "quota_rate_limit", envDirs: s.envDirs, workDir: s.workDir, accountId: "claude:a", nowMs: 10_000 },
        { kind: "quota_rate_limit", envDirs: s.envDirs, workDir: s.workDir, accountId: "claude:a", nowMs: 10_001 },
      );
      // Worker 1 acquires `.lock` and pauses before reading quota JSON.
      scheduler.step(1, trace);
      // Worker 2 tries `openSync(.lock, "wx")` -> EEXIST -> `statSync` sees fresh lock.
      scheduler.step(2, trace);
      scheduler.step(2, trace);
      // Worker 1 finishes writing consecutive_429s=1 and removes `.lock`; then Worker 2 acquires and writes 2.
      scheduler.drain(1, trace);
      scheduler.drain(2, trace);
      await Promise.all(done);
      const count = s.store.getAccountQuotaFile("claude:a")?.rate_limit?.consecutive_429s ?? 0;
      if (count !== 2) {
        return {
          schedulesChecked,
          failure: {
            rule: "LockMutualExclusion",
            detail: `Concurrent recordAccountRateLimit under fresh lock lost an update (expected consecutive_429s=2, got ${count}).`,
            trace,
            replay: "CONFIRMED ON REAL WORKER THREADS: real FsStateStore + underLock lost a rate-limit increment on disk.",
            replayConfirmed: true,
          },
        };
      }
    }

    // Schedule 2: Concurrent `updateLease` where Worker 2 commits between Worker 1's unlocked read and locked CAS write.
    {
      schedulesChecked++;
      const s = makeSandboxEnv(api, scratchDir, "lock-lease-cas");
      const lease = s.store.createLease({
        account_id: "claude:a",
        cli: "claude",
        tier: "medium",
        pid: process.pid,
        worktree_path: s.workDir,
        grace_remaining: 2,
        now_ms: 10_000,
      });
      const trace = [`Create lease ${lease.lease_id.slice(0, 8)} and start Worker 1 (move_requested=true) + Worker 2 (recordOptimisticTurnOnLease)`];
      const done = scheduler.start(
        { kind: "update_lease_field", op: "move", envDirs: s.envDirs, workDir: s.workDir, leaseId: lease.lease_id, nowMs: 10_010 },
        { kind: "update_lease_field", op: "turn", tokens: 5000, envDirs: s.envDirs, workDir: s.workDir, leaseId: lease.lease_id, nowMs: 10_020 },
      );
      // Worker 1 reads initial lease JSON (`before` snapshot) and pauses before `openSync(.lock)`.
      scheduler.pauseBefore(1, (lbl) => lbl.startsWith("openSync("), trace);
      // Worker 2 runs completely, committing `turns.length = 1`.
      scheduler.drain(2, trace);
      // Worker 1 resumes: CAS must detect the intervening change, retry, and preserve both writes.
      scheduler.drain(1, trace);
      await Promise.all(done);
      const saved = s.store.getLease(lease.lease_id);
      if (saved.turns.length !== 1 || saved.move_requested !== true) {
        return {
          schedulesChecked,
          failure: {
            rule: "LockMutualExclusion",
            detail: `Concurrent updateLease lost a write across read/lock boundary (turns=${saved.turns.length}, move_requested=${saved.move_requested}).`,
            trace,
            replay: "CONFIRMED ON REAL WORKER THREADS: real FsStateStore.updateLease lost a concurrent lease mutation.",
            replayConfirmed: true,
          },
        };
      }
    }

    // Schedule 3: Of two concurrent `reopenLease` calls on one stopped lease, exactly one wins.
    for (const secondArrives of ["before the first's claim", "between the first's claim and its move"]) {
      schedulesChecked++;
      const failure = await verifyOneResumeWins(api, scheduler, scratchDir, secondArrives);
      if (failure) return { schedulesChecked, failure };
    }

    // Schedule 4: Two waiters arrive at an abandoned stale `.lock` (older than LOCK_STALE_MS).
    // Tests both direct `underLock` mutual exclusion AND `FsStateStore.recordAccountRateLimit` write preservation!
    {
      schedulesChecked++;
      const s = makeSandboxEnv(api, scratchDir, "lock-stale-reclaim");
      const slugA = `${api.toSafeFileSlug("claude:a")}.json`;
      const target = join(s.paths.quotasDir, slugA);
      const staleLock = `${target}.lock`;
      writeFileSync(staleLock, "");
      utimesSync(staleLock, 0, 0);

      const trace = [
        `Crashed prior process left stale lock ${basename(staleLock)} (older than LOCK_STALE_MS)`,
        "Start Worker 1 and Worker 2 calling underLock(quotas/claude_a.json, action)",
      ];
      const done = scheduler.start(
        { kind: "under_lock_increment", envDirs: s.envDirs, workDir: s.workDir, targetFile: target },
        { kind: "under_lock_increment", envDirs: s.envDirs, workDir: s.workDir, targetFile: target },
      );

      // Both workers attempt `openSync(.lock, "wx")` -> EEXIST -> both reach `statSync(.lock)` in `awaitLock`.
      scheduler.step(1, trace);
      scheduler.step(2, trace);
      if (scheduler.label(1).startsWith("statSync(")) scheduler.step(1, trace);
      if (scheduler.label(2).startsWith("statSync(")) scheduler.step(2, trace);

      // Worker 1 reclaims the stale lock and enters `critical_section` (or finishes if lock fixed differently).
      scheduler.stepUntilNextIs(1, (lbl) => lbl.startsWith("critical_section"), trace);
      // While Worker 1 is inside `underLock`'s `action()`, step Worker 2 up to `critical_section` (if it breaks mutex) or until blocked on `openSync`.
      for (let i = 0; i < 6; i++) {
        if (scheduler.status(2) !== 1) break;
        const lbl = scheduler.label(2);
        if (lbl.startsWith("critical_section")) break;
        scheduler.step(2, trace);
        // Stop stepping Worker 2 if it cleanly backed off into a fresh `statSync` -> `Atomics.wait` retry loop without entering `critical_section`.
        if (i >= 3 && scheduler.label(2).startsWith("openSync(")) break;
      }
      if (scheduler.label(2).startsWith("critical_section")) {
        trace.push("Worker 2: enters critical_section while Worker 1 is STILL inside critical_section (concurrent holders = 2)");
      }
      scheduler.drain(1, trace);
      scheduler.drain(2, trace);
      await Promise.all(done);

      const maxConcurrent = scheduler.maxConcurrent();
      if (maxConcurrent > 1) {
        // Also demonstrate the concrete FsStateStore data-loss impact on `recordAccountRateLimit`!
        const sData = makeSandboxEnv(api, scratchDir, "lock-stale-dataloss");
        const quotaPath = join(sData.paths.quotasDir, slugA);
        const quotaLock = `${quotaPath}.lock`;
        writeFileSync(quotaLock, "");
        utimesSync(quotaLock, 0, 0);
        const lossTrace = [];
        const lossDone = scheduler.start(
          { kind: "quota_rate_limit", envDirs: sData.envDirs, workDir: sData.workDir, accountId: "claude:a", nowMs: 20_000 },
          { kind: "quota_rate_limit", envDirs: sData.envDirs, workDir: sData.workDir, accountId: "claude:a", nowMs: 20_001 },
        );
        scheduler.step(1, lossTrace);
        scheduler.step(2, lossTrace);
        if (scheduler.label(1).startsWith("statSync(")) scheduler.step(1, lossTrace);
        if (scheduler.label(2).startsWith("statSync(")) scheduler.step(2, lossTrace);
        // Worker 1 unlinks stale lock, acquires new lock, reads quota file (0), pauses before writeFileSync.
        scheduler.stepUntilNextIs(1, (lbl) => lbl.startsWith("writeFileSync("), lossTrace);
        // Worker 2 executes its pending `rmSync`, deleting Worker 1's live lock, acquires lock, reads quota file (0)!
        scheduler.stepUntilNextIs(2, (lbl) => lbl.startsWith("writeFileSync("), lossTrace);
        scheduler.drain(1, lossTrace);
        scheduler.drain(2, lossTrace);
        await Promise.all(lossDone);
        const finalCount = sData.store.getAccountQuotaFile("claude:a")?.rate_limit?.consecutive_429s ?? 0;

        return {
          schedulesChecked: schedulesChecked + 1,
          failure: {
            rule: "LockMutualExclusion",
            detail:
              `Two writers entered underLock("${basename(target)}") simultaneously (${maxConcurrent} concurrent holders) ` +
              `during stale-lock reclamation in clearStale (src/state/file-lock.ts), causing concurrent ` +
              `FsStateStore.recordAccountRateLimit calls to record consecutive_429s=${finalCount} instead of 2.`,
            trace,
            replay:
              `CONFIRMED ON REAL WORKER THREADS: two OS worker threads executing unmodified underLock + ` +
              `FsStateStore.recordAccountRateLimit simultaneously entered the critical section and lost a committed rate-limit write (consecutive_429s=${finalCount}/2).`,
            replayConfirmed: true,
          },
        };
      }
    }

    return { schedulesChecked, failure: null };
  } finally {
    await scheduler.close();
  }
}

/**
 * Verifies `PaidOverageAccounting`:
 *   1. Deterministic 2-worker concurrent `attributeOverageTurn` schedule on one paid account
 *      (checks whether unlocked `recordOverageTurnUsd` loses paid spend while marking leases billed).
 *   2. Exhaustive single-session & routing protocol checks across:
 *      - Included-first routing priority and cap disqualification in `selectAccount`
 *      - Duplicate hook idempotency (`PostToolUse` + `Stop` on same message id)
 *      - UTC month boundary reset (`YYYY-MM`)
 *      - Multi-message transcript turns (`[msg-1, msg-2]` before `Stop`)
 *      - Immediate `ROLLING_OVER` (0 grace) when attributed spend reaches `max_overage_usd`
 *   3. `fast-check` properties on `costUsdForUsage`, `isOverageSpendState`, and `recordOverageTurnUsd`.
 */
async function verifyPaidAccounting(api, workerOut, scratchDir, numRuns, seed) {
  let checksRun = 0;
  const subFailures = [];

  // 1. Concurrent 2-session attribution on the same paid-overflow account (`claude:paid`).
  const scheduler = new TwoWorkerScheduler(workerOut);
  try {
    checksRun++;
    const s = makeSandboxEnv(api, scratchDir, "paid-concurrent");
    const nowMs = Date.parse("2026-12-15T12:00:00Z");
    const lease1 = s.store.createLease({
      lease_id: "paid-lease-1",
      account_id: "claude:paid",
      cli: "claude",
      tier: "medium",
      pid: process.pid,
      worktree_path: s.workDir,
      grace_remaining: 2,
      now_ms: nowMs,
    });
    const lease2 = s.store.createLease({
      lease_id: "paid-lease-2",
      account_id: "claude:paid",
      cli: "claude",
      tier: "medium",
      pid: process.pid,
      worktree_path: s.workDir,
      grace_remaining: 2,
      now_ms: nowMs,
    });
    const tx1 = join(s.workDir, "tx1.jsonl");
    const tx2 = join(s.workDir, "tx2.jsonl");
    const usageRow = (id, outputTokens) =>
      JSON.stringify({
        timestamp: "2026-12-15T12:00:00Z",
        message: { id, model: "claude-opus-4-6", usage: { input_tokens: 100_000, output_tokens: outputTokens } },
      }) + "\n";
    writeFileSync(tx1, usageRow("msg-session-1", 40_000), "utf8");
    writeFileSync(tx2, usageRow("msg-session-2", 60_000), "utf8");

    const expected1 = api.costUsdForUsage(
      "claude-opus-4-6",
      { input: 100_000, output: 40_000, cache_write: 0, cache_read: 0 },
      s.paths,
    );
    const expected2 = api.costUsdForUsage(
      "claude-opus-4-6",
      { input: 100_000, output: 60_000, cache_write: 0, cache_read: 0 },
      s.paths,
    );
    const expectedTotal = expected1 + expected2;

    const trace = [
      `Start Lease 1 (msg-session-1 = $${expected1.toFixed(2)}) and Lease 2 (msg-session-2 = $${expected2.toFixed(2)}) calling attributeOverageTurn on claude:paid`,
    ];
    const done = scheduler.start(
      {
        kind: "attribute_overage_turn",
        envDirs: s.envDirs,
        workDir: s.workDir,
        leaseId: lease1.lease_id,
        transcriptPath: tx1,
        nowMs,
      },
      {
        kind: "attribute_overage_turn",
        envDirs: s.envDirs,
        workDir: s.workDir,
        leaseId: lease2.lease_id,
        transcriptPath: tx2,
        nowMs,
      },
    );

    const paidSlug = `${api.toSafeFileSlug("claude:paid")}.json`;
    // Step Worker 1 until it is ready to write the overage ledger file (`claude__paid.json.*.tmp`).
    // If `recordOverageTurnUsd` uses `underLock`, Worker 1 holds `claude__paid.json.lock` here!
    scheduler.pauseBefore(1, (lbl) => lbl.startsWith(`writeFileSync(${paidSlug}`), trace);
    // Step Worker 2: if unlocked, Worker 2 reads stale `claude__paid.json` ($0) before Worker 1 writes;
    // if locked by `underLock`, Worker 2 blocks on `openSync(claude__paid.json.lock)`.
    for (let i = 0; i < 6; i++) {
      if (scheduler.status(2) !== 1) break;
      const lbl = scheduler.label(2);
      if (lbl.startsWith(`writeFileSync(${paidSlug}`)) break;
      scheduler.step(2, trace);
      if (i >= 3 && lbl.startsWith(`openSync(${paidSlug}.lock`)) break;
    }
    scheduler.drain(1, trace);
    scheduler.drain(2, trace);
    await Promise.all(done);

    const ledgerAfter = api.loadOverageLedger(s.paths, "claude:paid", nowMs);
    const l1Billed = s.store.getLease(lease1.lease_id).billed_message_ids;
    const l2Billed = s.store.getLease(lease2.lease_id).billed_message_ids;

    if (Math.abs(ledgerAfter.attributed_usd - expectedTotal) > 1e-6) {
      subFailures.push({
        detail:
          `[1] Concurrent attributeOverageTurn on claude:paid recorded $${ledgerAfter.attributed_usd.toFixed(2)} ` +
          `instead of $${expectedTotal.toFixed(2)} ($${(expectedTotal - ledgerAfter.attributed_usd).toFixed(2)} lost), ` +
          `while lease1.billed_message_ids=${JSON.stringify(l1Billed)} and lease2.billed_message_ids=${JSON.stringify(l2Billed)} ` +
          `prevent re-billing the lost turn (recordOverageTurnUsd in src/overage/ledger.ts must hold underLock).`,
        trace,
        replay:
          `CONFIRMED ON REAL WORKER THREADS: two OS worker threads running unmodified attributeOverageTurn + ` +
          `recordOverageTurnUsd permanently dropped $${(expectedTotal - ledgerAfter.attributed_usd).toFixed(2)} from overage/claude_paid.json.`,
      });
    }
  } finally {
    await scheduler.close();
  }

  // 2. Multi-message turn completeness on a single session (`[msg-1, msg-2]` written before `Stop`).
  {
    checksRun++;
    const s = makeSandboxEnv(api, scratchDir, "paid-multimessage");
    const nowMs = Date.parse("2026-12-15T14:00:00Z");
    const cfg = api.createEmptyConfig();
    const account = Object.assign(
      api.buildDefaultAccountSpec({ cli: "claude", name: "paid", defaults: cfg.defaults, paths: s.paths }),
      { collector: "manual", max_overage_usd: 25 },
    );
    cfg.accounts.push(account);
    api.saveConfig(cfg, s.paths);
    s.store.recordAccountQuotes(
      account.id,
      account.windows.map((w) => ({
        account_id: account.id,
        window_id: w.id,
        probed_at_ms: nowMs,
        utilization: 1.0,
        resets_at_ms: nowMs + 3 * 3_600_000,
        status: "ok",
        latency_ms: 1,
      })),
    );
    const lease = s.store.createLease({
      account_id: account.id,
      cli: "claude",
      tier: "medium",
      pid: process.pid,
      worktree_path: s.workDir,
      grace_remaining: 2,
      now_ms: nowMs,
    });
    const tx = join(s.workDir, "multi.jsonl");
    const m1Cost = api.costUsdForUsage("claude-opus-4-6", { input: 100_000, output: 50_000, cache_write: 0, cache_read: 0 }, s.paths);
    const m2Cost = api.costUsdForUsage("claude-opus-4-6", { input: 20_000, output: 10_000, cache_write: 0, cache_read: 0 }, s.paths);
    writeFileSync(
      tx,
      [
        JSON.stringify({ timestamp: "2026-12-15T14:00:01Z", message: { id: "msg-1", model: "claude-opus-4-6", usage: { input_tokens: 100_000, output_tokens: 50_000 } } }),
        JSON.stringify({ timestamp: "2026-12-15T14:00:05Z", message: { id: "msg-2", model: "claude-opus-4-6", usage: { input_tokens: 20_000, output_tokens: 10_000 } } }),
      ].join("\n") + "\n",
      "utf8",
    );

    api.evaluateHookEvent(
      cfg,
      s.store,
      { event: "Stop", leaseId: lease.lease_id, cwd: s.workDir, category: "other", transcriptPath: tx },
      s.paths,
      nowMs + 1_000,
    );
    const ledger = api.loadOverageLedger(s.paths, account.id, nowMs + 1_000);
    const expected = m1Cost + m2Cost;
    if (Math.abs(ledger.attributed_usd - expected) > 1e-6) {
      subFailures.push({
        detail:
          `[2] Multi-message turn [msg-1 ($${m1Cost.toFixed(2)}), msg-2 ($${m2Cost.toFixed(2)})] attributed only ` +
          `$${ledger.attributed_usd.toFixed(2)} instead of $${expected.toFixed(2)} on Stop because ` +
          `attributeOverageTurn must bill every turn readUsageFromTranscriptSync returns.`,
        trace: [
          `Start paid-overflow session on ${account.id} (5h window at 100%, max_overage_usd=$25)`,
          `Model emits msg-1 ($${m1Cost.toFixed(2)}) whose tool is denied/skipped without PostToolUse, then emits msg-2 ($${m2Cost.toFixed(2)})`,
          `Hook Stop runs evaluateHookEvent -> attributeOverageTurn(transcriptPath)`,
          `Ledger records only msg-2 ($${ledger.attributed_usd.toFixed(2)}); msg-1 ($${m1Cost.toFixed(2)}) is skipped`,
        ],
        replay: "CONFIRMED ON REAL CODE: evaluateHookEvent + attributeOverageTurn skipped msg-1 on real JSONL transcript.",
      });
    }
  }

  // 3. `fast-check` properties on single-writer ledger idempotency, month rollover, pricing non-negativity, and `selectAccount` cap enforcement.
  const propDir = makeSandboxEnv(api, scratchDir, "paid-props");
  let runIdx = 0;
  checksRun++;
  try {
    await fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.constantFrom("m1", "m2", "m3", "m4"),
            cents: fc.integer({ min: -50, max: 2_000 }),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.integer({ min: 100, max: 5_000 }).map((c) => c / 100),
        (events, capUsd) => {
          const accountId = `claude:fc-${runIdx++}`;
          const decMs = Date.parse("2026-12-20T10:00:00Z");
          const janMs = Date.parse("2027-01-02T10:00:00Z");
          const seen = new Map();
          for (const ev of events) {
            const usd = ev.cents / 100;
            const res = api.recordOverageTurnUsd({
              paths: propDir.paths,
              accountId,
              messageId: ev.id,
              usd,
              nowMs: decMs,
            });
            if (!seen.has(ev.id)) {
              seen.set(ev.id, Math.max(0, usd));
              if (!res.recorded) return false;
            } else if (res.recorded) {
              return false;
            }
          }
          const expectedUsd = [...seen.values()].reduce((a, b) => a + b, 0);
          const decLedger = api.loadOverageLedger(propDir.paths, accountId, decMs);
          if (Math.abs(decLedger.attributed_usd - expectedUsd) > 1e-6) return false;

          const janLedger = api.loadOverageLedger(propDir.paths, accountId, janMs);
          if (janLedger.attributed_usd !== 0 || janLedger.billed_message_ids.length !== 0) return false;

          const cfg = api.createEmptyConfig();
          const spec = Object.assign(
            api.buildDefaultAccountSpec({ cli: "claude", name: `fc-${runIdx}`, defaults: cfg.defaults, paths: propDir.paths }),
            { id: accountId, collector: "manual", max_overage_usd: capUsd },
          );
          cfg.accounts.push(spec);
          propDir.store.recordAccountQuotes(
            accountId,
            spec.windows.map((w) => ({
              account_id: accountId,
              window_id: w.id,
              probed_at_ms: decMs,
              utilization: 1.0,
              resets_at_ms: decMs + 3 * 3_600_000,
              status: "ok",
              latency_ms: 1,
            })),
          );
          const routed = api.selectAccount(cfg, propDir.store, { tier: "medium", nowMs: decMs, worktreePath: propDir.workDir });
          if (expectedUsd >= capUsd) {
            return routed.chosen === null && routed.used_paid_overage_fallback === false;
          }
          return routed.chosen?.account_id === accountId && routed.used_paid_overage_fallback === true;
        },
      ),
      { numRuns, seed },
    );
  } catch (err) {
    subFailures.push({
      detail: `[3] fast-check paid ledger/routing law failed: ${err instanceof Error ? err.message : String(err)}`,
      trace: [],
      replay: "CONFIRMED ON REAL CODE: fast-check counterexample against real ledger + selectAccount.",
    });
  }

  if (subFailures.length === 0) return { checksRun, failure: null };
  return {
    checksRun,
    failure: {
      rule: "PaidOverageAccounting",
      detail: subFailures.map((f) => f.detail).join(" "),
      trace: subFailures.flatMap((f, idx) =>
        subFailures.length > 1 ? [`--- Finding ${idx + 1} ---`, ...f.trace] : f.trace,
      ),
      replay: subFailures.map((f) => f.replay).join(" | "),
      replayConfirmed: true,
    },
  };
}

const STATE_RANK = {
  ACTIVE: 0,
  DRAINING: 1,
  WRAPPING_UP: 2,
  ROLLING_OVER: 3,
  EXITED: 4,
};

const QUOTA_BANDS = [
  ["low", 0.4],
  ["warn", 0.86],
  ["ceil", 0.91],
  ["abort", 0.95],
];

const HARNESSES = ["claude", "agy", "grok", "opencode", "codex"];
const MODES = ["interactive", "headless"];
const ROLES = ["root", "child"];

const BASE_MS = Date.now();
const GRACE_BOUND = 2;

function isDeniedByAdapter(harness, outcome) {
  if (harness === "claude" || harness === "codex") return outcome.exitCode === 2;
  const parsed = outcome.stdout ? JSON.parse(outcome.stdout) : {};
  if (harness === "opencode") return parsed.allow === false;
  return parsed.decision === "deny";
}

function isContinuedByAdapter(harness, outcome) {
  if (!outcome.stdout) return false;
  const parsed = JSON.parse(outcome.stdout);
  if (harness === "agy") return parsed.decision === "continue";
  if (harness === "opencode") return Boolean(parsed.continueWith);
  return parsed.decision === "block";
}

function adapterDeliversNotice(harness, event, outcome) {
  if (!outcome.stdout) return false;
  const parsed = JSON.parse(outcome.stdout);
  if (harness === "claude" || harness === "codex" || harness === "grok") {
    return Boolean(parsed.hookSpecificOutput?.additionalContext);
  }
  if (harness === "agy") {
    return Boolean(parsed.injectSteps?.[0]?.systemMessage?.systemMessage);
  }
  if (harness === "opencode") {
    if (event === "Stop" || event === "StopFailure") return false;
    return Boolean(parsed.notice);
  }
  return false;
}

function quotaStateFromNotice(noticeText) {
  if (!noticeText) return null;
  // The last wrap-up call's notice is how a session hears it has none left.
  if (/out of quota|Wrap-up call permitted \(0 remaining/i.test(noticeText)) return "ROLLING_OVER";
  if (/reached its rollover limit|Wrap-up call permitted|Quota at ceiling/i.test(noticeText)) return "WRAPPING_UP";
  if (/is draining|reached drain watermark/i.test(noticeText)) return "DRAINING";
  return null;
}

function buildBfsEnv(api, scratchDir) {
  const workDir = join(scratchDir, "bfs");
  const envDirs = {
    USERPROFILE: workDir,
    APPDATA: join(workDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(workDir, "AppData", "Local"),
    HUNGRY_AGENTS_CONFIG_DIR: join(workDir, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(workDir, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(workDir, "state"),
  };
  const basePaths = api.resolveHungryPaths(envDirs, process.platform, workDir);

  class FastBfsStateStore extends api.FsStateStore {
    memLeases = new Map();
    memQuotas = new Map();

    getAccountQuotaFile(accountId) {
      const found = this.memQuotas.get(accountId);
      return found ? structuredClone(found) : null;
    }

    updateQuotaFile(accountId, change) {
      const file = this.getAccountQuotaFile(accountId) ?? { account_id: accountId, updated_at_ms: 0, windows: {} };
      const learnedAtMs = change(file);
      file.updated_at_ms = Math.max(file.updated_at_ms, learnedAtMs);
      this.memQuotas.set(accountId, structuredClone(file));
      return file;
    }

    getLease(leaseId) {
      const lease = this.memLeases.get(leaseId);
      if (!lease) return null;
      const copy = structuredClone(lease);
      copy.billed_message_ids ??= [];
      return copy;
    }

    saveLease(record) {
      this.memLeases.set(record.lease_id, structuredClone(record));
    }

    updateLease(leaseId, mutator) {
      const lease = this.getLease(leaseId);
      if (!lease) return null;
      mutator(lease);
      this.saveLease(lease);
      return lease;
    }

    listAllLeases() {
      return [...this.memLeases.values()].map((l) => structuredClone(l));
    }
  }

  const store = new FastBfsStateStore(basePaths);
  const config = api.createEmptyConfig();
  config.defaults.wrap_up_grace_calls = GRACE_BOUND;
  config.defaults.allow_git_commit_no_verify = false;

  for (const harness of HARNESSES) {
    for (const suffix of ["a", "b"]) {
      const spec = api.buildDefaultAccountSpec({
        cli: harness,
        name: suffix,
        includedOnly: true,
        defaults: config.defaults,
        paths: basePaths,
      });
      spec.collector = "manual";
      if (spec.windows.length === 0) {
        spec.windows = [api.buildDefaultWindowSpec("5h", 5, config.defaults.rollover_watermark)];
        for (const tierSpec of Object.values(spec.models)) {
          if (tierSpec) tierSpec.windows = ["5h"];
        }
      }
      for (const tierSpec of Object.values(spec.models)) {
        if (tierSpec) tierSpec.optimistic_turn_cost = 0.01;
      }
      config.accounts.push(spec);
    }
  }
  api.saveConfig(config, basePaths);

  const LEASE_ID = "00000000-0000-4000-8000-000000000001";
  const PARENT_ID = "00000000-0000-4000-8000-000000000000";

  const orchPathsByReport = {};
  for (const tag of ["root", "none", "current", "stale"]) {
    const orchDir = join(workDir, `orch-${tag}`);
    mkdirSync(orchDir, { recursive: true });
    const p = { ...basePaths, orchestrationDir: orchDir };
    orchPathsByReport[tag] = p;
    if (tag !== "root") {
      api.withAgentsStore(p, (agents) => {
        agents.upsertSpawn({
          spawn_id: "sp-1",
          root_lease_id: PARENT_ID,
          parent_lease_id: PARENT_ID,
          child_lease_id: LEASE_ID,
          spawn_seq: 1,
          terminal_backend: "hooks_only",
        });
        if (tag === "current" || tag === "stale") {
          agents.insertMessage({
            root_lease_id: PARENT_ID,
            from_lease_id: LEASE_ID,
            to_lease_id: PARENT_ID,
            kind: "result",
            deliver: "hook",
            body: "subtask complete",
            metadata: { outcome: "succeeded" },
            created_at_ms: BASE_MS + 100,
          });
        }
        if (tag === "stale") {
          const msg = agents.insertMessage({
            root_lease_id: PARENT_ID,
            from_lease_id: PARENT_ID,
            to_lease_id: LEASE_ID,
            kind: "context",
            deliver: "hook",
            body: "follow-up subtask",
            created_at_ms: BASE_MS + 200,
          });
          agents.markHookPresented([msg.id]);
        }
      });
    }
  }

  return { workDir, basePaths, store, config, LEASE_ID, PARENT_ID, orchPathsByReport };
}

function materializeState(env, api, st) {
  const { store, config, LEASE_ID, PARENT_ID, orchPathsByReport } = env;
  const accountId = `${st.harness}:${st.stint === 0 ? "a" : "b"}`;
  const account = config.accounts.find((a) => a.id === accountId);
  const paths = st.role === "root" ? orchPathsByReport.root : orchPathsByReport[st.report];
  const handoffFile = store.handoffFilePath(LEASE_ID);

  if (st.handoff === "fresh") {
    if (!env.handoffOnDisk) {
      writeFileSync(handoffFile, "# Handoff\n\nin progress\n", "utf8");
      env.handoffOnDisk = true;
    }
  } else if (env.handoffOnDisk) {
    rmSync(handoffFile, { force: true });
    env.handoffOnDisk = false;
  }

  const startedAtMs = st.stint === 0 ? BASE_MS : BASE_MS + 60_000;
  const nowMs = startedAtMs + st.clockOffsetMs;

  const leaseRecord = {
    lease_id: LEASE_ID,
    parent_lease_id: st.role === "child" ? PARENT_ID : null,
    account_id: accountId,
    cli: st.harness,
    tier: "medium",
    model_id: account.models.medium?.model ?? null,
    state: st.leaseState,
    pid: process.pid,
    host: "verify-host",
    worktree_path: env.workDir,
    started_at_ms: startedAtMs,
    heartbeat_at_ms: startedAtMs + st.heartbeatOffsetMs,
    ended_at_ms: st.leaseState === "EXITED" ? nowMs : null,
    exit_code: st.exitCode,
    grace_remaining: st.grace,
    estimated_cached_tokens: 0,
    handoff_path: st.handoffPathSet ? handoffFile : null,
    billed_message_ids: [],
    turns: Array.from({ length: st.optimisticHalfTurns }, (_, idx) => ({
      at_ms: startedAtMs + 10 + idx,
      delta_utilization: 0.005,
      window_ids: account.windows.map((w) => w.id),
      est_tokens: 4000,
    })),
    ...(st.turnEndedOffsetMs !== null ? { turn_ended_at_ms: startedAtMs + st.turnEndedOffsetMs } : {}),
    ...(st.moveRequested ? { move_requested: true } : {}),
    ...(st.handoffNudged ? { handoff_nudged: true } : {}),
    ...(st.notifiedState ? { notified_state: st.notifiedState } : {}),
    ...(st.leftAccountA ? { left_accounts: [{ account_id: `${st.harness}:a`, at_ms: BASE_MS + 50_000 }] } : {}),
  };
  store.saveLease(leaseRecord);

  const bandValue = Object.fromEntries(QUOTA_BANDS)[st.quotaBand];
  const quoteKey = `${accountId}:${bandValue}`;
  if (env.lastQuoteKey !== quoteKey) {
    store.recordAccountQuotes(
      accountId,
      account.windows.map((w) => ({
        account_id: accountId,
        window_id: w.id,
        probed_at_ms: startedAtMs,
        utilization: bandValue,
        resets_at_ms: startedAtMs + 3 * 3_600_000,
        status: "ok",
        latency_ms: 1,
      })),
    );
    env.lastQuoteKey = quoteKey;
  }

  return { accountId, account, paths, handoffFile, startedAtMs, nowMs };
}

function readBackState(prev, store, LEASE_ID, handoffFile, startedAtMs, extra = {}) {
  const saved = store.getLease(LEASE_ID);
  const freshHandoff =
    existsSync(handoffFile) && readFileSync(handoffFile, "utf8").length > 0 ? "fresh" : "none";
  return {
    ...prev,
    leaseState: saved.state,
    grace: saved.grace_remaining,
    handoff: freshHandoff,
    handoffPathSet: saved.handoff_path !== null,
    optimisticHalfTurns: saved.turns.filter((t) => !t.account_id || t.account_id === saved.account_id).length,
    heartbeatOffsetMs: Math.max(0, saved.heartbeat_at_ms - startedAtMs),
    turnEndedOffsetMs: saved.turn_ended_at_ms !== undefined ? Math.max(0, saved.turn_ended_at_ms - startedAtMs) : null,
    moveRequested: saved.move_requested === true,
    handoffNudged: saved.handoff_nudged === true,
    notifiedState: saved.notified_state ?? null,
    exitCode: saved.exit_code,
    ...extra,
  };
}

function stateKey(st) {
  const notifiedDelivered =
    !st.notifiedState || st.notifiedState === "ACTIVE" || st.deliveredNotices.includes(st.notifiedState) ? 1 : 0;
  return [
    st.harness,
    st.mode,
    st.role,
    st.stint,
    st.quotaBand,
    st.didReset ? 1 : 0,
    st.leaseState,
    st.grace,
    Math.min(GRACE_BOUND + 1, st.wrapUpCallsUsed),
    st.handoff,
    st.handoffPathSet ? 1 : 0,
    st.turnOpen ? 1 : 0,
    st.stopContinued ? 1 : 0,
    st.moveRequested ? 1 : 0,
    st.handoffNudged ? 1 : 0,
    st.notifiedState ?? "-",
    notifiedDelivered,
    st.report,
    st.outcome ?? "-",
  ].join("|");
}

function taskFor(api, harness, mode) {
  const argvByHarness = {
    claude: mode === "headless" ? ["-p", "solve task"] : ["solve task"],
    agy: mode === "headless" ? ["-p", "solve task"] : ["-i", "solve task"],
    grok: mode === "headless" ? ["-p", "solve task"] : ["solve task"],
    opencode: mode === "headless" ? ["run", "solve task"] : ["--prompt", "solve task"],
    codex: mode === "headless" ? ["exec", "solve task"] : ["solve task"],
  };
  return api.readSessionTask(harness, argvByHarness[harness]);
}

function runBfsModelCheck(api, scratchDir, selectedRules) {
  const rolloverRules = ["CeilingGate", "RolloverContinuity", "StateNoticeDelivery"];
  if (!selectedRules.some((r) => rolloverRules.includes(r))) {
    return { statesVisited: 0, transitionsChecked: 0, failures: new Map() };
  }

  const env = buildBfsEnv(api, scratchDir);
  const { store, config, LEASE_ID } = env;
  const activeRules = new Set(selectedRules);
  const failures = new Map();

  const recordViolation = (rule, trace, detail, stateSnapshot) => {
    if (!activeRules.has(rule) || failures.has(rule)) return;
    failures.set(rule, { rule, trace, detail, state: stateSnapshot });
  };

  const queue = [];
  const visited = new Set();

  for (const harness of HARNESSES) {
    const rolesForHarness = harness === "claude" ? ROLES : ["root"];
    for (const mode of MODES) {
      for (const role of rolesForHarness) {
        const init = {
          harness,
          mode,
          role,
          backupEligible: true,
          stint: 0,
          quotaBand: "low",
          didReset: false,
          leaseState: "ACTIVE",
          grace: GRACE_BOUND,
          wrapUpCallsUsed: 0,
          handoff: "none",
          handoffPathSet: false,
          optimisticHalfTurns: 0,
          clockOffsetMs: 1_000,
          heartbeatOffsetMs: 0,
          turnOpen: true,
          stopContinued: false,
          turnEndedOffsetMs: null,
          moveRequested: false,
          handoffNudged: false,
          notifiedState: null,
          report: role === "child" ? "none" : "root",
          deliveredNotices: [],
          leftAccountA: false,
          exitCode: null,
          outcome: null,
        };
        const k = stateKey(init);
        visited.add(k);
        queue.push({ state: init, trace: [`Start ${mode} ${role} session on ${harness}:a (grace=${GRACE_BOUND})`] });
      }
    }
  }

  let transitionsChecked = 0;
  const savedPath = process.env.PATH;
  process.env.PATH = "";
  try {
    const enqueue = (nextState, nextTrace) => {
      if (
        nextState.notifiedState &&
        nextState.notifiedState !== "ACTIVE" &&
        !nextState.deliveredNotices.includes(nextState.notifiedState)
      ) {
        recordViolation(
          "StateNoticeDelivery",
          nextTrace,
          `lease.notified_state was set to "${nextState.notifiedState}" on ${nextState.harness}, ` +
            `but no notice for "${nextState.notifiedState}" was delivered or queued to the ${nextState.harness} model ` +
            `(delivered notices: [${nextState.deliveredNotices.join(", ") || "none"}]).`,
          nextState,
        );
      }

      const key = stateKey(nextState);
      if (visited.has(key)) return;
      visited.add(key);
      queue.push({ state: nextState, trace: nextTrace });
    };

    for (let head = 0; head < queue.length; head++) {
      const { state: st, trace } = queue[head];
      if (st.outcome === "exited_0" || st.outcome === "exited_75" || st.stint >= 1) continue;

      const bandOrder = QUOTA_BANDS.map(([b]) => b);
      const curIdx = bandOrder.indexOf(st.quotaBand);
      for (let bIdx = 0; bIdx < QUOTA_BANDS.length; bIdx++) {
        const [band, pct] = QUOTA_BANDS[bIdx];
        const climbs = !st.didReset && bIdx > curIdx;
        const resets = !st.didReset && band === "low" && curIdx > 0 && st.leaseState !== "ACTIVE";
        if (!climbs && !resets) continue;
        transitionsChecked++;
        enqueue(
          { ...st, quotaBand: band, didReset: st.didReset || resets },
          [...trace, `Quota reading on ${st.harness}:a becomes ${band} (${(pct * 100).toFixed(0)}%)`],
        );
      }

      if (st.turnOpen) {
        if (st.harness === "agy" || st.harness === "opencode") {
          transitionsChecked++;
          const ctx = materializeState(env, api, st);
          const input = { event: "PreInvocation", leaseId: LEASE_ID, cwd: env.workDir, category: "other" };
          const verdict = api.runManagedHookPipeline({
            leaseId: LEASE_ID,
            input,
            paths: ctx.paths,
            store,
            harness: st.harness,
            config,
          });
          const rendered = api.renderHookOutcome(st.harness, input, verdict);
          const delivered = new Set(st.deliveredNotices);
          if (adapterDeliversNotice(st.harness, "PreInvocation", rendered)) {
            const tagged = quotaStateFromNotice(verdict.systemNotice);
            if (tagged) delivered.add(tagged);
          }
          const next = readBackState(st, store, LEASE_ID, ctx.handoffFile, ctx.startedAtMs, {
            deliveredNotices: [...delivered],
            clockOffsetMs: st.clockOffsetMs + 500,
          });
          if (STATE_RANK[next.leaseState] < STATE_RANK[st.leaseState] || next.grace > st.grace) {
            recordViolation(
              "CeilingGate",
              [...trace, `Hook PreInvocation runs on ${st.harness}`],
              `PreInvocation regressed lease from (${st.leaseState}, grace=${st.grace}) to (${next.leaseState}, grace=${next.grace}).`,
              next,
            );
          }
          enqueue(next, [...trace, `Hook PreInvocation runs on ${st.harness} -> lease.state=${next.leaseState}`]);
        }

        const atOrAboveCeiling =
          st.quotaBand === "ceil" ||
          st.quotaBand === "abort" ||
          st.leaseState === "WRAPPING_UP" ||
          st.leaseState === "ROLLING_OVER";
        const allToolCases = [
          {
            label: 'PreToolUse("npm test" [normal shell])',
            kind: "normal",
            input: { event: "PreToolUse", leaseId: LEASE_ID, cwd: env.workDir, toolName: "Bash", category: "shell", shellCommand: "npm test" },
          },
          {
            label: 'PreToolUse("git status" [wrap-up git])',
            kind: "wrapup_git",
            input: { event: "PreToolUse", leaseId: LEASE_ID, cwd: env.workDir, toolName: "Bash", category: "shell", shellCommand: "git status" },
          },
          {
            label: "PreToolUse(write handoff.md [wrap-up handoff])",
            kind: "wrapup_handoff",
            input: {
              event: "PreToolUse",
              leaseId: LEASE_ID,
              cwd: env.workDir,
              toolName: "Write",
              category: "write",
              targetPath: store.handoffFilePath(LEASE_ID),
            },
          },
          {
            label: "PreToolUse(budget_status [self_mcp])",
            kind: "self_mcp",
            input: {
              event: "PreToolUse",
              leaseId: LEASE_ID,
              cwd: env.workDir,
              toolName: "mcp__hungry-agents__budget_status",
              category: "self_mcp",
            },
          },
        ];
        const toolCases = atOrAboveCeiling ? allToolCases : [allToolCases[0]];

        for (const tc of toolCases) {
          transitionsChecked++;
          const ctx = materializeState(env, api, st);
          const verdict = api.runManagedHookPipeline({
            leaseId: LEASE_ID,
            input: tc.input,
            paths: ctx.paths,
            store,
            harness: st.harness,
            config,
          });
          const rendered = api.renderHookOutcome(st.harness, tc.input, verdict);
          if (verdict.allow && tc.kind === "wrapup_handoff") {
            writeFileSync(ctx.handoffFile, "# Handoff\n\nwritten via Write tool\n", "utf8");
            env.handoffOnDisk = true;
          }
          const delivered = new Set(st.deliveredNotices);
          if (adapterDeliversNotice(st.harness, "PreToolUse", rendered)) {
            const tagged = quotaStateFromNotice(verdict.systemNotice);
            if (tagged) delivered.add(tagged);
          }
          const next = readBackState(st, store, LEASE_ID, ctx.handoffFile, ctx.startedAtMs, {
            deliveredNotices: [...delivered],
            clockOffsetMs: st.clockOffsetMs + 500,
          });
          const usedWrapUpCall =
            verdict.allow &&
            tc.kind !== "self_mcp" &&
            (st.leaseState === "WRAPPING_UP" || next.leaseState === "WRAPPING_UP" || next.leaseState === "ROLLING_OVER");
          next.wrapUpCallsUsed = st.wrapUpCallsUsed + (usedWrapUpCall ? 1 : 0);
          const stepTrace = [
            ...trace,
            `${tc.label} on ${st.harness} -> allow=${verdict.allow}, state=${next.leaseState}, grace=${next.grace}, wrapUpUsed=${next.wrapUpCallsUsed}`,
          ];

          const adapterDenied = isDeniedByAdapter(st.harness, rendered);
          if (!verdict.allow && !adapterDenied) {
            recordViolation(
              "CeilingGate",
              stepTrace,
              `Hook verdict denied ${tc.label} (allow=false), but ${st.harness} renderHookOutcome did not deny the tool (${JSON.stringify(rendered)}).`,
              next,
            );
          }
          if (STATE_RANK[next.leaseState] < STATE_RANK[st.leaseState] || next.grace > st.grace) {
            recordViolation(
              "CeilingGate",
              stepTrace,
              `PreToolUse regressed lease from (${st.leaseState}, grace=${st.grace}) to (${next.leaseState}, grace=${next.grace}).`,
              next,
            );
          }
          if (next.wrapUpCallsUsed > GRACE_BOUND) {
            recordViolation(
              "CeilingGate",
              stepTrace,
              `Permitted ${next.wrapUpCallsUsed} wrap-up tool calls at/past rollover ceiling, exceeding wrap_up_grace_calls=${GRACE_BOUND}.`,
              next,
            );
          }
          if (usedWrapUpCall && (next.grace !== st.grace - 1 || (next.grace === 0 && next.leaseState !== "ROLLING_OVER"))) {
            recordViolation(
              "CeilingGate",
              stepTrace,
              `Permitted wrap-up tool ${tc.label} at rollover ceiling did not spend 1 grace call (grace ${st.grace} -> ${next.grace}, state=${next.leaseState}).`,
              next,
            );
          }
          if ((st.leaseState === "WRAPPING_UP" || next.leaseState === "WRAPPING_UP") && tc.kind === "normal" && verdict.allow) {
            recordViolation(
              "CeilingGate",
              stepTrace,
              `Non-wrap-up tool ${tc.label} was permitted while lease was in WRAPPING_UP.`,
              next,
            );
          }
          if (st.leaseState === "ROLLING_OVER" && verdict.allow) {
            recordViolation(
              "CeilingGate",
              stepTrace,
              `Tool ${tc.label} was permitted while lease was already in ROLLING_OVER.`,
              next,
            );
          }
          if (st.grace === 0 && (st.leaseState === "WRAPPING_UP" || st.leaseState === "ROLLING_OVER") && verdict.allow) {
            recordViolation(
              "CeilingGate",
              stepTrace,
              `Tool ${tc.label} was permitted with grace_remaining=0 at or past rollover ceiling.`,
              next,
            );
          }

          enqueue(next, stepTrace);
        }

        if (st.leaseState !== "ROLLING_OVER" && st.optimisticHalfTurns < 1) {
          transitionsChecked++;
          const postCtx = materializeState(env, api, st);
          const postInput = {
            event: "PostToolUse",
            leaseId: LEASE_ID,
            cwd: env.workDir,
            toolName: "Bash",
            category: "shell",
            shellCommand: "git status",
          };
          const postVerdict = api.runManagedHookPipeline({
            leaseId: LEASE_ID,
            input: postInput,
            paths: postCtx.paths,
            store,
            harness: st.harness,
            config,
          });
          const postRendered = api.renderHookOutcome(st.harness, postInput, postVerdict);
          const postDelivered = new Set(st.deliveredNotices);
          if (adapterDeliversNotice(st.harness, "PostToolUse", postRendered)) {
            const tagged = quotaStateFromNotice(postVerdict.systemNotice);
            if (tagged) postDelivered.add(tagged);
          }
          const afterPost = readBackState(st, store, LEASE_ID, postCtx.handoffFile, postCtx.startedAtMs, {
            deliveredNotices: [...postDelivered],
            clockOffsetMs: st.clockOffsetMs + 500,
          });
          const postTrace = [...trace, `Hook PostToolUse runs on ${st.harness} -> state=${afterPost.leaseState}`];
          if (STATE_RANK[afterPost.leaseState] < STATE_RANK[st.leaseState] || afterPost.grace > st.grace) {
            recordViolation(
              "CeilingGate",
              postTrace,
              `PostToolUse regressed lease from (${st.leaseState}, grace=${st.grace}) to (${afterPost.leaseState}, grace=${afterPost.grace}).`,
              afterPost,
            );
          }
          enqueue(afterPost, postTrace);
        }

        for (const move of [false, true]) {
          if (st.handoff === "fresh" && st.moveRequested === move) continue;
          transitionsChecked++;
          const ctx = materializeState(env, api, st);
          const leaseBefore = store.getLease(LEASE_ID);
          api.writeExplicitHandoff({
            store,
            lease: leaseBefore,
            summaryMarkdown: "Completed step 1; step 2 remaining.",
            move,
            nowMs: ctx.nowMs,
          });
          env.handoffOnDisk = true;
          const next = readBackState(st, store, LEASE_ID, ctx.handoffFile, ctx.startedAtMs, {
            clockOffsetMs: st.clockOffsetMs + 500,
          });
          enqueue(
            next,
            [...trace, `Agent calls checkpoint_handoff(${move ? "move=true" : "move=false"}) -> writes handoff file`],
          );
        }

        if (st.role === "child") {
          if (st.report === "none") {
            transitionsChecked++;
            enqueue(
              { ...st, report: "current" },
              [...trace, 'Child calls post_to_parent(kind="result", outcome="succeeded")'],
            );
          } else if (st.report === "current") {
            transitionsChecked++;
            enqueue(
              { ...st, report: "stale" },
              [...trace, "Parent sends follow-up work via send_to_child -> prior result is no longer current"],
            );
          }
        }

        {
          transitionsChecked++;
          const ctx = materializeState(env, api, st);
          const stopInput = {
            event: "Stop",
            leaseId: LEASE_ID,
            cwd: env.workDir,
            category: "other",
            ...(st.stopContinued ? { stopContinued: true } : {}),
          };
          const verdict = api.runManagedHookPipeline({
            leaseId: LEASE_ID,
            input: stopInput,
            paths: ctx.paths,
            store,
            harness: st.harness,
            config,
          });
          const rendered = api.renderHookOutcome(st.harness, stopInput, verdict);
          const continued = isContinuedByAdapter(st.harness, rendered);
          const delivered = new Set(st.deliveredNotices);
          if (adapterDeliversNotice(st.harness, "Stop", rendered)) {
            const tagged = quotaStateFromNotice(verdict.systemNotice);
            if (tagged) delivered.add(tagged);
          }
          const next = readBackState(st, store, LEASE_ID, ctx.handoffFile, ctx.startedAtMs, {
            turnOpen: continued,
            stopContinued: continued ? true : st.stopContinued,
            turnEndedOffsetMs: continued ? null : st.clockOffsetMs,
            deliveredNotices: [...delivered],
            clockOffsetMs: st.clockOffsetMs + 500,
          });
          const stopTrace = [
            ...trace,
            continued
              ? `Hook Stop runs on ${st.harness} -> continues turn with handoff nudge (lease.state=${next.leaseState})`
              : `Hook Stop runs on ${st.harness} -> turn ends (lease.state=${next.leaseState})`,
          ];
          if (STATE_RANK[next.leaseState] < STATE_RANK[st.leaseState] || next.grace > st.grace) {
            recordViolation(
              "CeilingGate",
              stopTrace,
              `Stop regressed lease from (${st.leaseState}, grace=${st.grace}) to (${next.leaseState}, grace=${next.grace}).`,
              next,
            );
          }
          enqueue(next, stopTrace);
        }

        {
          transitionsChecked++;
          const ctx = materializeState(env, api, st);
          const checkAtMs = ctx.startedAtMs + st.heartbeatOffsetMs + 5 * 60_000 + 1_000;
          const current = store.getLease(LEASE_ID);
          const due = api.isRotationDue(current, checkAtMs, ctx.handoffFile);
          const reported = api.hasReported(ctx.paths, LEASE_ID);
          const kills = due && !(st.mode === "headless" && current.turn_ended_at_ms) && (current.move_requested || !reported);
          if (kills) {
            const afterSupervisor = applySupervisorAfterExit(env, api, st, true, [
              ...trace,
              "5m idle elapses -> supervisor watch sends SIGTERM (stopped=true)",
            ]);
            checkRolloverContinuity(api, env, st, afterSupervisor, recordViolation);
            enqueue(afterSupervisor.state, afterSupervisor.trace);
          }
        }
      } else if (st.mode === "interactive") {
        for (const backupEligible of [true, false]) {
          transitionsChecked++;
          const branchSt = { ...st, backupEligible };
          const ctx = materializeState(env, api, branchSt);
          const settleCheckMs = ctx.startedAtMs + (branchSt.turnEndedOffsetMs ?? branchSt.clockOffsetMs) + 3_500;
          const current = store.getLease(LEASE_ID);
          const due = api.isRotationDue(current, settleCheckMs, ctx.handoffFile);
          const reported = api.hasReported(ctx.paths, LEASE_ID);
          const kills = due && (current.move_requested || !reported);
          if (kills) {
            const afterKill = applySupervisorAfterExit(env, api, branchSt, true, [
              ...trace,
              `3s SETTLE_MS elapses after Stop (backup=${backupEligible ? `${st.harness}:b ready` : "none"}) -> supervisor watch sends SIGTERM (stopped=true)`,
            ]);
            checkRolloverContinuity(api, env, branchSt, afterKill, recordViolation);
            enqueue(afterKill.state, afterKill.trace);
          }
        }
      } else {
        for (const backupEligible of [true, false]) {
          transitionsChecked++;
          const branchSt = { ...st, backupEligible };
          const afterExit = applySupervisorAfterExit(env, api, branchSt, false, [
            ...trace,
            `Headless ${st.harness} process exits 0 at end of turn (stopped=false, backup=${backupEligible ? `${st.harness}:b ready` : "none"})`,
          ]);
          checkRolloverContinuity(api, env, branchSt, afterExit, recordViolation);
          enqueue(afterExit.state, afterExit.trace);
        }
      }

      if (st.turnOpen && st.leaseState === "DRAINING" && st.optimisticHalfTurns === 0) {
        transitionsChecked++;
        const ctx = materializeState(env, api, st);
        env.lastQuoteKey = null;
        store.recordAccountQuotes(
          ctx.accountId,
          ctx.account.windows.map((w) => ({
            account_id: ctx.accountId,
            window_id: w.id,
            probed_at_ms: ctx.startedAtMs,
            utilization: 0.896,
            resets_at_ms: ctx.startedAtMs + 3 * 3_600_000,
            status: "ok",
            latency_ms: 1,
          })),
        );
        const stopInput = { event: "Stop", leaseId: LEASE_ID, cwd: env.workDir, category: "other" };
        const verdict = api.runManagedHookPipeline({
          leaseId: LEASE_ID,
          input: stopInput,
          paths: ctx.paths,
          store,
          harness: st.harness,
          config,
        });
        const rendered = api.renderHookOutcome(st.harness, stopInput, verdict);
        const continued = isContinuedByAdapter(st.harness, rendered);
        const delivered = new Set(st.deliveredNotices);
        if (adapterDeliversNotice(st.harness, "Stop", rendered)) {
          const tagged = quotaStateFromNotice(verdict.systemNotice);
          if (tagged) delivered.add(tagged);
        }
        const next = readBackState(st, store, LEASE_ID, ctx.handoffFile, ctx.startedAtMs, {
          quotaBand: "ceil",
          turnOpen: continued,
          turnEndedOffsetMs: continued ? null : st.clockOffsetMs,
          deliveredNotices: [...delivered],
          clockOffsetMs: st.clockOffsetMs + 500,
        });
        enqueue(next, [
          ...trace,
          `Quota reaches 89.6% and Hook Stop adds +0.5% optimistic turn burn -> crosses 90% into ${next.leaseState} on Stop`,
        ]);
      }
    }
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }

  return {
    statesVisited: visited.size,
    transitionsChecked,
    failures,
  };
}

function applySupervisorAfterExit(env, api, st, stopped, traceBefore) {
  const { store, config, LEASE_ID } = env;
  const ctx = materializeState(env, api, st);
  const task = taskFor(api, st.harness, st.mode);
  const latest = store.getLease(LEASE_ID);
  const move = api.hasMoreToDo(latest, stopped, task, {
    paths: ctx.paths,
    handoffFilePath: (id) => store.handoffFilePath(id),
  });
  if (api.ensureFallbackHandoffOnExit(store, latest, ctx.nowMs)) {
    env.handoffOnDisk = true;
  }

  if (!move) {
    store.updateLease(LEASE_ID, (l) => {
      l.state = "EXITED";
      l.ended_at_ms = ctx.nowMs;
      l.exit_code = 0;
    });
    const next = readBackState(st, store, LEASE_ID, ctx.handoffFile, ctx.startedAtMs, {
      outcome: "exited_0",
    });
    return {
      moved: false,
      state: next,
      trace: [...traceBefore, `session-entry hasMoreToDo(stopped=${stopped}, headless=${task.headless}) returns false -> finish(0)`],
    };
  }

  if (!st.backupEligible) {
    store.updateLease(LEASE_ID, (l) => {
      l.state = "EXITED";
      l.ended_at_ms = ctx.nowMs;
      l.exit_code = api.EXIT_QUOTA_ROLLOVER;
    });
    const next = readBackState(st, store, LEASE_ID, ctx.handoffFile, ctx.startedAtMs, {
      outcome: "exited_75",
    });
    return {
      moved: false,
      state: next,
      trace: [
        ...traceBefore,
        `session-entry hasMoreToDo returns true, no eligible backup account -> finish(EXIT_QUOTA_ROLLOVER=${api.EXIT_QUOTA_ROLLOVER})`,
      ],
    };
  }

  api.leaveAccount(store, LEASE_ID);
  const backupSpec = config.accounts.find((a) => a.id === `${st.harness}:b`);
  api.moveLease(
    store,
    LEASE_ID,
    {
      account_id: backupSpec.id,
      cli: backupSpec.cli,
      model_spec: backupSpec.models.medium,
    },
    GRACE_BOUND,
  );
  const rotated = store.getLease(LEASE_ID);
  const next = {
    ...st,
    stint: st.stint + 1,
    quotaBand: "low",
    leaseState: rotated.state,
    grace: rotated.grace_remaining,
    wrapUpCallsUsed: 0,
    handoffPathSet: rotated.handoff_path !== null,
    optimisticHalfTurns: 0,
    turnOpen: true,
    stopContinued: false,
    turnEndedOffsetMs: rotated.turn_ended_at_ms ?? null,
    moveRequested: rotated.move_requested === true,
    handoffNudged: rotated.handoff_nudged === true,
    notifiedState: rotated.notified_state ?? null,
    deliveredNotices: [],
    leftAccountA: true,
    outcome: "rotated",
  };
  return {
    moved: true,
    state: next,
    trace: [...traceBefore, `session-entry moves lease ${LEASE_ID.slice(0, 8)} from ${st.harness}:a to ${st.harness}:b`],
  };
}

function checkRolloverContinuity(api, env, beforeExit, afterExit, recordViolation) {
  const ctx = materializeState(env, api, beforeExit);
  const leaseBefore = env.store.getLease(env.LEASE_ID);
  const spent = api.isQuotaSpent(leaseBefore.state);
  const freshHandoff = api.hasFreshHandoff(leaseBefore, ctx.handoffFile);
  const handedOff = leaseBefore.move_requested === true || (leaseBefore.state === "DRAINING" && freshHandoff);
  const reported = api.hasReported(ctx.paths, env.LEASE_ID);
  const unfinished = leaseBefore.move_requested === true || !reported;

  if (unfinished && (spent || handedOff) && afterExit.state.outcome === "exited_0") {
    const trigger = leaseBefore.move_requested
      ? "move_requested=true"
      : spent
        ? `quota-spent state ${leaseBefore.state}`
        : "DRAINING with a fresh handoff file";
    recordViolation(
      "RolloverContinuity",
      afterExit.trace,
      `Unfinished ${beforeExit.mode} ${beforeExit.role} session had ${trigger}, ` +
        `but session-entry exited 0 instead of rotating to ${beforeExit.harness}:b (or exiting ${api.EXIT_QUOTA_ROLLOVER}).`,
      afterExit.state,
    );
  }

  if (!unfinished && afterExit.state.outcome === "rotated") {
    recordViolation(
      "RolloverContinuity",
      afterExit.trace,
      `Child session already had a current result and no move_requested, yet rotated to ${beforeExit.harness}:b anyway.`,
      afterExit.state,
    );
  }

  if (afterExit.state.outcome === "rotated") {
    if (
      afterExit.state.leaseState !== "ACTIVE" ||
      afterExit.state.grace !== GRACE_BOUND ||
      afterExit.state.moveRequested ||
      afterExit.state.handoffNudged ||
      afterExit.state.notifiedState !== null
    ) {
      recordViolation(
        "CeilingGate",
        afterExit.trace,
        `moveLease left stale quota state on the new account stint: ${JSON.stringify(afterExit.state)}.`,
        afterExit.state,
      );
    }
  }
}

async function runFastCheckProperties(api, selectedRules, numRuns, seed) {
  if (!selectedRules.includes("CeilingGate")) return { checked: 0, failures: [] };

  const failures = [];
  let checked = 0;

  const runProp = async (name, prop) => {
    checked++;
    try {
      await fc.assert(prop, { numRuns, seed });
    } catch (err) {
      failures.push({
        rule: "CeilingGate",
        propertyName: name,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const defaults = api.createEmptyConfig().defaults;
  const leaseStateArb = fc.constantFrom("ACTIVE", "DRAINING", "WRAPPING_UP", "ROLLING_OVER");
  const windowEvalArb = fc.record({
    window_id: fc.constantFrom("5h", "7d", "monthly"),
    effective_utilization: fc.integer({ min: 0, max: 150 }).map((n) => n / 100),
    hard_limit: fc.integer({ min: 50, max: 100 }).map((n) => n / 100),
  });

  await runProp(
    "resolveLeaseStateTransition is monotonic and routes grace<=0 at rollover to ROLLING_OVER",
    fc.property(
      leaseStateArb,
      fc.integer({ min: 0, max: 10 }),
      fc.array(windowEvalArb, { minLength: 1, maxLength: 4 }),
      (state, grace, windows) => {
        const thresholds = api.computeWindowThresholds(windows, defaults);
        const next = api.resolveLeaseStateTransition(state, grace, thresholds);
        if (STATE_RANK[next.nextState] < STATE_RANK[state]) return false;
        if (next.graceRemaining > grace) return false;
        if (thresholds.triggeredHardAbort && (next.nextState !== "ROLLING_OVER" || next.graceRemaining !== 0)) {
          return false;
        }
        if ((thresholds.triggeredRollover || state === "WRAPPING_UP") && grace <= 0 && next.nextState !== "ROLLING_OVER") {
          return false;
        }
        return true;
      },
    ),
  );

  const disallowedGitSub = fc.constantFrom("push", "pull", "fetch", "rebase", "merge", "reset", "checkout", "clean");
  const nonSaveCommand = fc.oneof(
    fc.constantFrom("npm test", "node index.js", "pytest", "rm -rf build", "curl https://example.com"),
    disallowedGitSub.map((sub) => `git ${sub}`),
    disallowedGitSub.map((sub) => `git -C ../other ${sub}`),
    fc.constantFrom("git status | cat", "git diff > out.patch", "git status & echo hi", "git add $(whoami)", "git commit -n -m wip"),
  );

  await runProp(
    "decidePreToolUseVerdict blocks all non-wrap-up commands in WRAPPING_UP and everything in ROLLING_OVER",
    fc.property(
      fc.constantFrom("WRAPPING_UP", "ROLLING_OVER"),
      fc.integer({ min: 0, max: 6 }),
      nonSaveCommand,
      (state, grace, cmd) => {
        const thresholds = {
          maxUtil: state === "ROLLING_OVER" ? 0.96 : 0.91,
          triggeredWarn: true,
          triggeredRollover: true,
          triggeredHardAbort: state === "ROLLING_OVER",
          summary: "5h=91.0%/90%",
        };
        const transition = api.resolveLeaseStateTransition(state, grace, thresholds);
        const verdict = api.decidePreToolUseVerdict({
          accountId: "claude:a",
          handoffTarget: "/tmp/handoffs/lease-1.md",
          allowGitNoVerify: false,
          input: {
            event: "PreToolUse",
            leaseId: "lease-1",
            cwd: "/repo",
            toolName: "Bash",
            category: "shell",
            shellCommand: cmd,
          },
          transition,
          thresholds,
        });
        return verdict.allow === false && verdict.graceRemaining <= grace;
      },
    ),
  );

  await runProp(
    "decidePreToolUseVerdict spends 1 grace per permitted wrap-up command and enters ROLLING_OVER at 0",
    fc.property(
      fc.integer({ min: 0, max: 6 }),
      fc.constantFrom("git status", "git add -A && git commit -m save", 'hungry-agents handoff --summary "wip"'),
      (grace, saveCmd) => {
        const thresholds = {
          maxUtil: 0.91,
          triggeredWarn: true,
          triggeredRollover: true,
          triggeredHardAbort: false,
          summary: "5h=91.0%/90%",
        };
        const transition = api.resolveLeaseStateTransition("WRAPPING_UP", grace, thresholds);
        const verdict = api.decidePreToolUseVerdict({
          accountId: "claude:a",
          handoffTarget: "/tmp/handoffs/lease-1.md",
          allowGitNoVerify: false,
          input: {
            event: "PreToolUse",
            leaseId: "lease-1",
            cwd: "/repo",
            toolName: "Bash",
            category: "shell",
            shellCommand: saveCmd,
          },
          transition,
          thresholds,
        });
        if (grace <= 0) return verdict.allow === false && verdict.leaseState === "ROLLING_OVER";
        return (
          verdict.allow === true &&
          verdict.graceRemaining === grace - 1 &&
          verdict.leaseState === (grace - 1 === 0 ? "ROLLING_OVER" : "WRAPPING_UP")
        );
      },
    ),
  );

  await runProp(
    "computeOverageDollarThresholds triggers rollover and hard abort whenever spentUsd >= capUsd",
    fc.property(
      fc.integer({ min: 1, max: 50_000 }).map((cents) => cents / 100),
      fc.integer({ min: 0, max: 80_000 }).map((cents) => cents / 100),
      (capUsd, spentUsd) => {
        const verdict = api.computeOverageDollarThresholds(spentUsd, capUsd);
        if (spentUsd >= capUsd) {
          return verdict.triggeredRollover && verdict.triggeredHardAbort && verdict.triggeredWarn;
        }
        return !verdict.triggeredRollover && !verdict.triggeredHardAbort;
      },
    ),
  );

  return { checked, failures };
}

function replayRolloverContinuityRealProcess(api, distDir, scratchDir, failure) {
  const st = failure.state;
  const dir = join(scratchDir, "replay-rollover");
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const envDirs = {
    USERPROFILE: dir,
    APPDATA: join(dir, "AppData", "Roaming"),
    LOCALAPPDATA: join(dir, "AppData", "Local"),
    HUNGRY_AGENTS_CONFIG_DIR: join(dir, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(dir, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(dir, "state"),
  };
  const paths = api.resolveHungryPaths(envDirs, process.platform, dir);
  const store = new api.FsStateStore(paths);
  const config = api.createEmptyConfig();
  for (const suffix of ["a", "b"]) {
    const spec = api.buildDefaultAccountSpec({
      cli: st.harness,
      name: suffix,
      includedOnly: true,
      defaults: config.defaults,
      paths,
    });
    spec.collector = "manual";
    if (spec.windows.length === 0) {
      spec.windows = [api.buildDefaultWindowSpec("5h", 5, config.defaults.rollover_watermark)];
      for (const tierSpec of Object.values(spec.models)) {
        if (tierSpec) tierSpec.windows = ["5h"];
      }
    }
    config.accounts.push(spec);
  }
  api.saveConfig(config, paths);

  const now = Date.now();
  for (const [id, util] of [
    [`${st.harness}:a`, 0.86],
    [`${st.harness}:b`, st.backupEligible ? 0.1 : 0.99],
  ]) {
    const acc = config.accounts.find((a) => a.id === id);
    store.recordAccountQuotes(
      id,
      acc.windows.map((w) => ({
        account_id: id,
        window_id: w.id,
        probed_at_ms: now,
        utilization: util,
        resets_at_ms: now + 3 * 3_600_000,
        status: "ok",
        latency_ms: 1,
      })),
    );
  }

  const runsFile = join(dir, "runs.jsonl");
  const cliMjs = join(distDir, "cli.mjs");
  const hookMjs = join(distDir, "hook.mjs");
  const moveFlag = st.moveRequested ? ', "--move"' : "";
  const binaryNames = {
    claude: "claude",
    agy: "agy",
    grok: "grok",
    opencode: "opencode",
    codex: "codex",
  };
  const binPath = join(binDir, binaryNames[st.harness]);
  const fakeScript = `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const runsFile = ${JSON.stringify(runsFile)};
const count = existsSync(runsFile) ? readFileSync(runsFile, "utf8").trim().split("\\n").filter(Boolean).length : 0;
appendFileSync(runsFile, JSON.stringify({ run: count + 1, lease: process.env.HUNGRY_AGENTS_LEASE_ID, argv: process.argv.slice(2) }) + "\\n");

if (count === 0) {
  execFileSync(process.execPath, [${JSON.stringify(hookMjs)}, "--harness", ${JSON.stringify(st.harness)}, "--event", "PreToolUse"], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" } }),
  });
  execFileSync(process.execPath, [${JSON.stringify(cliMjs)}, "handoff", "--summary", "step 1 done, step 2 left"${moveFlag}]);
  execFileSync(process.execPath, [${JSON.stringify(hookMjs)}, "--harness", ${JSON.stringify(st.harness)}, "--event", "Stop"], {
    input: "{}",
  });
}
`;
  writeFileSync(binPath, fakeScript, { mode: 0o755 });

  const sessionArgs =
    st.mode === "headless"
      ? st.harness === "opencode"
        ? ["run", "solve task"]
        : st.harness === "codex"
          ? ["exec", "solve task"]
          : ["-p", "solve task"]
      : st.harness === "agy"
        ? ["-i", "solve task"]
        : st.harness === "opencode"
          ? ["--prompt", "solve task"]
          : ["solve task"];

  const res = spawnSync(
    process.execPath,
    [join(distDir, "session.mjs"), "--cli", st.harness, "--", ...sessionArgs],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        ...envDirs,
        HOME: dir,
        HUNGRY_AGENTS_FORCE_ACCOUNT: `${st.harness}:a`,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      },
    },
  );

  const runs = existsSync(runsFile)
    ? readFileSync(runsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  const confirmed = res.status === 0 && runs.length === 1;
  return {
    confirmed,
    summary: confirmed
      ? `CONFIRMED ON REAL PROCESS: dist/session.mjs exited with code 0 after 1 stint on ${st.harness}:a without starting ${st.harness}:b.`
      : `UNCONFIRMED ON REAL PROCESS: dist/session.mjs exited ${res.status} across ${runs.length} stint(s). Inspect model assumptions.`,
  };
}

async function replayOpenCodeNoticeRealPlugin(api, distDir, scratchDir) {
  const dir = join(scratchDir, "replay-opencode");
  mkdirSync(dir, { recursive: true });
  const envDirs = {
    USERPROFILE: dir,
    APPDATA: join(dir, "AppData", "Roaming"),
    LOCALAPPDATA: join(dir, "AppData", "Local"),
    HUNGRY_AGENTS_CONFIG_DIR: join(dir, "config"),
    HUNGRY_AGENTS_DATA_DIR: join(dir, "data"),
    HUNGRY_AGENTS_STATE_DIR: join(dir, "state"),
  };
  const paths = api.resolveHungryPaths(envDirs, process.platform, dir);
  const store = new api.FsStateStore(paths);
  const config = api.createEmptyConfig();
  const spec = api.buildDefaultAccountSpec({
    cli: "opencode",
    name: "a",
    includedOnly: true,
    defaults: config.defaults,
    paths,
  });
  spec.collector = "manual";
  spec.windows = [api.buildDefaultWindowSpec("5h", 5, config.defaults.rollover_watermark)];
  for (const tierSpec of Object.values(spec.models)) {
    if (tierSpec) {
      tierSpec.windows = ["5h"];
      tierSpec.optimistic_turn_cost = 0.01;
    }
  }
  config.accounts.push(spec);
  api.saveConfig(config, paths);

  const now = Date.now();
  const lease = store.createLease({
    account_id: "opencode:a",
    cli: "opencode",
    tier: "medium",
    pid: process.pid,
    worktree_path: dir,
    grace_remaining: GRACE_BOUND,
    now_ms: now,
  });
  store.recordAccountQuotes("opencode:a", [
    {
      account_id: "opencode:a",
      window_id: "5h",
      probed_at_ms: now,
      utilization: 0.896,
      resets_at_ms: now + 3 * 3_600_000,
      status: "ok",
      latency_ms: 1,
    },
  ]);

  const savedEnv = { ...process.env };
  Object.assign(process.env, {
    ...envDirs,
    HOME: dir,
    HUNGRY_AGENTS_LEASE_ID: lease.lease_id,
    HUNGRY_AGENTS_NODE: process.execPath,
  });

  try {
    const pluginMod = await import(pathToFileURL(join(distDir, "opencode-plugin.mjs")).href);
    const sessionHooks = new Map();
    const toolHooks = new Map();
    const synthetics = [];
    await pluginMod.default.setup({
      tool: {
        hook: async (name, cb) => {
          toolHooks.set(name, cb);
        },
      },
      session: {
        hook: async (name, cb) => {
          sessionHooks.set(name, cb);
        },
        get: async () => ({}),
        synthetic: async (msg) => {
          synthetics.push(msg.text);
        },
      },
    });

    const firstSystem = [];
    await sessionHooks.get("context")({ sessionID: "oc-1", system: firstSystem });
    await sessionHooks.get("experimental.idle")({ sessionID: "oc-1" });
    const afterStopLease = store.getLease(lease.lease_id);
    const secondSystem = [];
    await sessionHooks.get("context")({ sessionID: "oc-1", system: secondSystem });

    const allModelText = [...secondSystem.map((s) => s.text), ...synthetics].join("\n");
    const hasWrappingUpNotice = /reached its rollover limit|Only git status\/diff\/add\/commit\/stash/i.test(allModelText);
    const confirmed = afterStopLease.notified_state === "WRAPPING_UP" && !hasWrappingUpNotice;
    return {
      confirmed,
      summary: confirmed
        ? 'CONFIRMED ON REAL PLUGIN: dist/opencode-plugin.mjs + dist/hook.mjs set lease.notified_state="WRAPPING_UP" on Stop and never delivered the WRAPPING_UP notice on Stop or the next PreInvocation context hook.'
        : "UNCONFIRMED ON REAL PLUGIN: WRAPPING_UP notice reached the model or notified_state was not set.",
    };
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  }
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        rule: { type: "string" },
        runs: { type: "string" },
        seed: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    });
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}`);
    process.exit(2);
  }

  if (parsed.values.help) {
    console.log(HELP);
    process.exit(0);
  }

  const selectedRules = parsed.values.rule ? [parsed.values.rule] : [...RULES];
  for (const r of selectedRules) {
    if (!RULES.includes(r)) {
      console.error(`Unknown --rule "${r}". Choose one of: ${RULES.join(", ")}`);
      process.exit(2);
    }
  }
  const numRuns = parsed.values.runs ? Number(parsed.values.runs) : 300;
  const seed = parsed.values.seed ? Number(parsed.values.seed) : 424242;
  if (!Number.isInteger(numRuns) || numRuns < 1 || !Number.isInteger(seed)) {
    console.error("--runs must be a positive integer and --seed must be an integer.");
    process.exit(2);
  }

  const startedAt = Date.now();
  const scratchDir = makeScratchRoot();
  let compiled;
  try {
    compiled = await compileLiveRepo(scratchDir);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }

  const bfs = runBfsModelCheck(compiled.api, scratchDir, selectedRules);
  const propRes = await runFastCheckProperties(compiled.api, selectedRules, numRuns, seed);
  const lockRes = selectedRules.includes("LockMutualExclusion")
    ? await verifyFileLocks(compiled.api, compiled.workerOut, scratchDir)
    : { schedulesChecked: 0, failure: null };
  const paidRes = selectedRules.includes("PaidOverageAccounting")
    ? await verifyPaidAccounting(compiled.api, compiled.workerOut, scratchDir, numRuns, seed)
    : { checksRun: 0, failure: null };

  const ruleReports = [];
  for (const rule of selectedRules) {
    if (rule === "LockMutualExclusion") {
      const f = lockRes.failure;
      ruleReports.push({
        rule,
        ok: !f,
        property: RULE_DOCS[rule].property,
        harm: RULE_DOCS[rule].harm,
        counterexample: f
          ? {
              source: "worker-syscall-schedule",
              detail: f.detail,
              steps: f.trace,
              replay: f.replay,
              replayConfirmed: f.replayConfirmed,
            }
          : null,
      });
      continue;
    }

    if (rule === "PaidOverageAccounting") {
      const f = paidRes.failure;
      ruleReports.push({
        rule,
        ok: !f,
        property: RULE_DOCS[rule].property,
        harm: RULE_DOCS[rule].harm,
        counterexample: f
          ? {
              source: "worker-syscall-schedule+protocol",
              detail: f.detail,
              steps: f.trace,
              replay: f.replay,
              replayConfirmed: f.replayConfirmed,
            }
          : null,
      });
      continue;
    }

    const bfsFail = bfs.failures.get(rule);
    const fcFail = propRes.failures.find((f) => f.rule === rule);
    let replay = null;
    if (bfsFail && rule === "RolloverContinuity") {
      replay = replayRolloverContinuityRealProcess(compiled.api, compiled.distDir, scratchDir, bfsFail);
    } else if (bfsFail && rule === "StateNoticeDelivery" && bfsFail.state.harness === "opencode") {
      replay = await replayOpenCodeNoticeRealPlugin(compiled.api, compiled.distDir, scratchDir);
    }
    const ok = !bfsFail && !fcFail;
    ruleReports.push({
      rule,
      ok,
      property: RULE_DOCS[rule].property,
      harm: RULE_DOCS[rule].harm,
      counterexample: bfsFail
        ? {
            source: "bfs-model-check",
            detail: bfsFail.detail,
            steps: bfsFail.trace,
            replay: replay?.summary ?? null,
            replayConfirmed: replay?.confirmed ?? null,
          }
        : fcFail
          ? {
              source: "fast-check",
              detail: `${fcFail.propertyName}: ${fcFail.detail}`,
              steps: [],
              replay: null,
              replayConfirmed: null,
            }
          : null,
    });
  }

  const ok = ruleReports.every((r) => r.ok);
  const elapsedMs = Date.now() - startedAt;

  if (parsed.values.json) {
    console.log(
      JSON.stringify(
        {
          ok,
          elapsed_ms: elapsedMs,
          bounds: {
            harnesses: HARNESSES,
            modes: MODES,
            roles: ROLES,
            wrap_up_grace_calls: GRACE_BOUND,
            max_stints: 2,
            quota_bands: Object.fromEntries(QUOTA_BANDS),
            concurrent_workers: 2,
            fast_check_runs: numRuns,
            fast_check_seed: seed,
          },
          stats: {
            bfs_states_visited: bfs.statesVisited,
            bfs_transitions_checked: bfs.transitionsChecked,
            lock_schedules_checked: lockRes.schedulesChecked,
            paid_accounting_checks: paidRes.checksRun,
            fast_check_properties: propRes.checked + (selectedRules.includes("PaidOverageAccounting") ? 1 : 0),
          },
          rules: ruleReports,
        },
        null,
        2,
      ),
    );
    process.exit(ok ? 0 : 1);
  }

  console.log(
    `Quota rollover, lock & paid-accounting verification (${bfs.statesVisited} BFS states, ` +
      `${bfs.transitionsChecked} transitions, ${lockRes.schedulesChecked} lock schedules, ` +
      `${paidRes.checksRun} paid-accounting checks, ${propRes.checked} rollover fast-check properties x ${numRuns} runs in ${elapsedMs}ms)\n`,
  );
  for (const r of ruleReports) {
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.rule}`);
    console.log(`  Property: ${r.property}`);
    if (!r.ok && r.counterexample) {
      console.log(`  Harm:     ${r.harm}`);
      console.log(`  Finding:  ${r.counterexample.detail}`);
      if (r.counterexample.steps.length > 0) {
        console.log("  Shortest counterexample:");
        r.counterexample.steps.forEach((step, idx) => {
          console.log(`    ${idx + 1}. ${step}`);
        });
      }
      if (r.counterexample.replay) {
        console.log(`  Replay:   ${r.counterexample.replay}`);
      }
    }
    console.log("");
  }

  process.exit(ok ? 0 : 1);
}

// verify-exit.mjs imports the scheduler and bundling from here.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
