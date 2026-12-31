import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { configRefresher, loadConfig } from "../config/schema.js";
import { ensureFallbackHandoffOnExit } from "../handoff/fallback.js";
import { ATTACH_CHILD_ENV, attachChildSession } from "../orchestration/attach.js";
import { resolveHungryPaths } from "../paths.js";
import { describeCandidates, waitForAccount } from "../scheduler/recovery.js";
import { modelAccessOverride } from "../collectors/claude-model-access.js";
import { selectForcedModel } from "../scheduler/engine.js";
import { isQuotaSpent } from "../scheduler/rollover-policy.js";
import { refreshModelLists } from "../collectors/models.js";
import { routeWorkForTier } from "../session/routed-launcher.js";
import {
  EXIT_QUOTA_ROLLOVER,
  exportSession,
  hasReported,
  hasWorkLeft,
  isHandedOff,
  heldAccounts,
  isRotationDue,
  pickRequestedMove,
  leaveAccount,
  moveLease,
  announceResume,
  reopenLease,
  notifyParent,
  readSessionTask,
  rotatedArgs,
  rotationPrompt,
  type SessionTask,
  droppedFlags,
  withDroppedFlags,
} from "../session/rotation.js";
import { FsStateStore } from "../state/fs-store.js";
import { KILL_AFTER_MS, startOf } from "../state/processes.js";
import {
  type AccountSpec,
  CAPABILITY_TIERS,
  type CapabilityTier,
  type CandidateEvaluation,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  type HarnessId,
  type HungryConfig,
  type LeaseRecord,
} from "../types.js";
import { trustCodexHooks } from "./codex.js";
import { prepareSessionLaunchConfig } from "./profile-setup.js";
import { namedPrompt, nameArgs } from "../harness/session-name.js";
import { leaseName } from "../orchestration/session-list.js";
import { nameRexWindow } from "../orchestration/terminal-backends/rex.js";
import { commandFor, findBinary } from "../harness/find-binary.js";

const WATCH_MS = 1_000;
/** How long a child that has already reported is left before we look again; each look opens the database. */
const REPORTED_RECHECK_MS = 10_000;
const NAME_MS = 3_000;

const log = (line: string): void => {
  process.stderr.write(`[hungry-agents] ${line}\n`);
};

/** Asks a harness to end, and kills it if it has not. */
function stopHarness(harness: ChildProcess, signal: NodeJS.Signals): void {
  harness.kill(signal);
  // Ctrl-C may only interrupt a turn. Once the harness has exited, killing it does nothing.
  if (signal !== "SIGINT") setTimeout(() => harness.kill("SIGKILL"), KILL_AFTER_MS).unref();
}

const logged = new Set<string>();

/** Says what went wrong, once: a timer may run into it every second. */
function logOnce(err: unknown): void {
  // Each try to replace a file names a temporary file of its own.
  const problem = (err instanceof Error ? err.message : String(err)).replace(/\.\d+\.[0-9a-f]{8}\.tmp/g, "");
  if (!logged.has(problem)) log(problem);
  logged.add(problem);
}

/** For work whose failure must not end this process, which would leave its harness running or lose its exit code. */
function attempt<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch (err) {
    logOnce(err);
    return undefined;
  }
}

/** Puts a terminal back after we stop a full-screen harness under it. */
function restoreTerminal(): void {
  if (!process.stdin.isTTY) return;
  process.stdout.write("\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[<u\x1b[?25h\x1b[0m\n");
  spawnSync("stty", ["sane"], { stdio: ["inherit", "ignore", "ignore"] });
}

/** What the launcher runs us with: `--cli <id> -- <the CLI's own arguments>`. */
function parseArgv([flag, id, dashes, ...userArgs]: string[]): { cli: HarnessId; userArgs: string[] } {
  const cli = HARNESS_IDS.find((known) => known === id);
  if (flag !== "--cli" || !cli || dashes !== "--") {
    throw new Error(`Usage: session.mjs --cli <${HARNESS_IDS.join("|")}> -- [args]. Run "hungry-agents open" instead`);
  }
  return { cli, userArgs };
}

type Placement = { account: AccountSpec } & Pick<CandidateEvaluation, "model_spec" | "model_tier">;

/** The account and model the launcher chose, or a fresh placement for a direct invocation. */
async function placeSession(
  config: HungryConfig,
  store: FsStateStore,
  cli: HarnessId,
  tier: CapabilityTier,
  userArgs: string[],
): Promise<Placement> {
  const keepModel = modelAccessOverride(userArgs);
  const forced = config.accounts.find((a) => a.id === process.env["HUNGRY_AGENTS_FORCE_ACCOUNT"] && a.cli === cli);
  if (forced?.models[tier]) {
    const chosenTier = CAPABILITY_TIERS.find((t) => t === process.env["HUNGRY_AGENTS_MODEL_TIER"]);
    const spec = chosenTier && forced.models[chosenTier];
    if (spec) {
      return {
        account: forced,
        model_spec: { ...spec, model: process.env["HUNGRY_AGENTS_MODEL_ID"] },
        model_tier: chosenTier === tier ? undefined : chosenTier,
      };
    }
    await refreshModelLists([forced], store.paths);
    const choice = await selectForcedModel(forced, tier, store.paths, Boolean(keepModel));
    if (!choice) {
      throw new Error(
        `"${forced.id}" needs usage credits for ${forced.models[tier].model} and has no usable lower tier. ` +
          'Set one with "hungry-agents account model".',
      );
    }
    return { account: forced, ...choice };
  }

  const routing = await routeWorkForTier(config, store, store.paths, { cli, tier, keepModel });
  const { chosen } = routing;
  if (!chosen) {
    log(
      `No eligible "${cli}" account available for tier "${tier}":${describeCandidates(routing)}\n` +
        `Tip: Run "hungry-agents status" or "hungry-agents dispatch --tier ${tier}" to route across other harnesses.`,
    );
    process.exit(EXIT_QUOTA_ROLLOVER);
  }
  return { account: config.accounts.find((a) => a.id === chosen.account_id)!, ...chosen };
}

/** Records the session, and passes its id to whoever launched it. */
function openLease(
  store: FsStateStore,
  { account, model_spec, model_tier }: Placement,
  tier: CapabilityTier,
  graceCalls: number,
  sessionEnv: NodeJS.ProcessEnv,
): LeaseRecord {
  const resumedLeaseId = process.env["HUNGRY_AGENTS_RESUME_LEASE"];
  const run = { tier, pid: process.pid, worktree_path: process.cwd(), grace_remaining: graceCalls };
  const asked = process.env["HUNGRY_AGENTS_PARENT_LEASE_ID"];
  const lease = resumedLeaseId
    ? reopenLease(
        store,
        resumedLeaseId,
        { account_id: account.id, cli: account.cli, model_spec, model_tier },
        { ...run, parent_lease_id: asked },
      )
    : store.createLease({
        ...run,
        pid_started: startOf(process.pid),
        parent_lease_id: asked ?? null,
        account_id: account.id,
        cli: account.cli,
        model_id: model_spec.model ?? null,
        model_tier,
      });
  const rexBlock = process.env["REX_BLOCK"]?.trim();
  const sessionName = process.env["HUNGRY_AGENTS_SESSION_NAME"];
  delete sessionEnv["HUNGRY_AGENTS_SESSION_NAME"];
  store.updateLease(lease.lease_id, (l) => {
    if (rexBlock) l.rex_block = rexBlock;
    if (sessionName) l.session_name = sessionName;
  });

  delete sessionEnv["HUNGRY_AGENTS_RESUME_LEASE"];
  if (resumedLeaseId || process.env[ATTACH_CHILD_ENV]) {
    // One launch only: sessions started from inside this one must not re-attach.
    delete process.env[ATTACH_CHILD_ENV];
    delete sessionEnv[ATTACH_CHILD_ENV];
    try {
      attachChildSession(store, store.paths, lease);
      if (resumedLeaseId) announceResume(store, lease);
    } catch (err) {
      log(`Could not attach to parent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (process.env["HUNGRY_AGENTS_LEASE_OUT_FILE"]) {
    try {
      writeFileSync(process.env["HUNGRY_AGENTS_LEASE_OUT_FILE"], lease.lease_id, "utf8");
    } catch {
      // The launcher times out and says so.
    }
  }
  return lease;
}

/** Whether a session whose harness has exited goes on elsewhere, or is over. */
function hasMoreToDo(lease: LeaseRecord, stopped: boolean, task: SessionTask, store: FsStateStore): boolean {
  // A headless run exits as its turn ends, usually before the watch can stop it.
  const handedOff = task.headless && isHandedOff(lease, store.handoffFilePath(lease.lease_id));
  if (!stopped && !isQuotaSpent(lease.state) && !handedOff) return false;
  return hasWorkLeft(store, lease);
}

/** A session whose harness has exited, and the task it was given. */
interface MovingSession {
  config: HungryConfig;
  store: FsStateStore;
  tier: CapabilityTier;
  task: SessionTask;
  lease: LeaseRecord;
  graceCalls: number;
}

interface NextRun {
  lease: LeaseRecord;
  placement: Placement;
  binary: string;
  argv: string[];
  transcript: string | null;
}

/** Moves the session to another account, waiting for one if need be. Null when there is nowhere to go. */
async function moveSession({ config, store, tier, task, lease, graceCalls }: MovingSession): Promise<NextRun | null> {
  const { paths } = store;
  const leaseId = lease.lease_id;
  const handoffPath = store.handoffFilePath(leaseId);
  const spent = isQuotaSpent(lease.state);
  const { transcript, name } = exportSession(config, paths, lease);
  const prompt = namedPrompt(name, rotationPrompt(task, handoffPath, transcript, spent));
  const left = attempt(() => leaveAccount(store, leaseId)) ?? lease;
  log(`Handing off from "${left.account_id}"; moving this session to another account.`);

  const refresh = configRefresher(config, paths, log);
  const keepModel = modelAccessOverride(task.args, task.cli);
  const route = () => routeWorkForTier(refresh(), store, paths, { tier, emitScope: false, keepModel });
  const waitForQuota = () =>
    waitForAccount({
      config,
      route,
      pick: (eligible) => eligible.find((c) => c.cli === left.cli),
      heldUntil: heldAccounts(left),
      log,
      onWait: (message) => notifyParent(paths, leaseId, `Waiting, not finished and not hung: ${message}.`),
    });
  const candidate =
    lease.move_requested === true && !spent
      ? pickRequestedMove((await route()).candidates, left, heldAccounts(left))
      : (await waitForQuota()).candidate;
  const binary = candidate && findBinary(HARNESS_BINARY_NAMES[candidate.cli]);
  if (!binary) return null;

  const account = config.accounts.find((a) => a.id === candidate.account_id)!;
  const moved = moveLease(store, leaseId, candidate, graceCalls) ?? lease;
  if (name) {
    attempt(() =>
      store.updateLease(leaseId, (l) => {
        l.session_name = name;
      }),
    );
  }
  const dropped = droppedFlags(task, candidate.cli);
  const warning = dropped.length
    ? ` Not enforced on ${candidate.cli}: \`${dropped.join(" ")}\`, from its ${task.cli} launch.`
    : "";
  if (warning) log(warning.trim());
  notifyParent(paths, leaseId, `Moved to ${account.id}.${warning}`);
  return {
    lease: moved,
    placement: { account, ...candidate },
    binary,
    argv: rotatedArgs(task, candidate.cli, withDroppedFlags(prompt, task, candidate.cli)),
    transcript,
  };
}

/** Shows the session's name on its terminal window, as it gets one or is renamed. */
function syncWindowName(store: FsStateStore, leaseId: string): void {
  const lease = store.getLease(leaseId);
  if (!lease?.rex_block) return;
  // A child without a pane of its own runs in its parent's, and must not rename that.
  const parent = lease.parent_lease_id ? store.getLease(lease.parent_lease_id) : null;
  if (parent && parent.state !== "EXITED" && parent.rex_block === lease.rex_block) return;
  const name = leaseName(lease, store.paths);
  if (!name || name === lease.window_name) return;
  nameRexWindow(process.env, name, lease.window_name);
  store.updateLease(leaseId, (l) => {
    l.window_name = name;
  });
}

async function runSession(): Promise<void> {
  const { cli, userArgs } = parseArgv(process.argv.slice(2));
  process.title = `ha:${cli}`;
  const paths = resolveHungryPaths();
  const realBinary = findBinary(HARNESS_BINARY_NAMES[cli]);
  if (!realBinary) {
    log(`"${HARNESS_BINARY_NAMES[cli]}" not found on PATH. Install it, or pick another CLI with --cli.`);
    process.exit(127);
  }
  const sessionEnv: NodeJS.ProcessEnv = { ...process.env };
  const config = loadConfig(paths);
  const store = new FsStateStore(paths);
  const graceCalls = config.defaults.wrap_up_grace_calls;
  const tier =
    CAPABILITY_TIERS.find((t) => t === process.env["HUNGRY_AGENTS_TIER"]) ?? config.defaults.default_tier;
  let placement = await placeSession(config, store, cli, tier, userArgs);
  delete sessionEnv["HUNGRY_AGENTS_MODEL_TIER"];
  delete sessionEnv["HUNGRY_AGENTS_MODEL_ID"];
  const lease = openLease(store, placement, tier, graceCalls, sessionEnv);
  const leaseId = lease.lease_id;
  const handoffPath = store.handoffFilePath(leaseId);

  let lastRead = lease;
  const readLease = (): LeaseRecord | null => {
    const current = store.getLease(leaseId);
    if (current) lastRead = current;
    return current;
  };

  const finish = (exitCode: number, recordedCode = exitCode): never => {
    attempt(() =>
      store.updateLease(leaseId, (l) => {
        l.state = "EXITED";
        l.ended_at_ms = Date.now();
        l.exit_code = recordedCode;
      }),
    );
    process.exit(exitCode);
  };

  let child: ChildProcess | null = null;
  let stoppedBySignal = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    if (signal === "SIGHUP" && process.platform === "win32") continue;
    process.on(signal, () => {
      stoppedBySignal = true;
      // Between accounts there is no harness to pass it to.
      if (!child) finish(130, EXIT_QUOTA_ROLLOVER);
      else stopHarness(child, signal);
    });
  }

  /** Runs one harness until it exits, stopping it once the session should move, or end with its task finished. */
  const runHarness = async (
    binary: string,
    userArgv: string[],
    headless: boolean,
  ): Promise<{ code: number | null; stopped: boolean }> => {
    const { account, model_spec: modelSpec, model_tier } = placement;
    if (model_tier) {
      log(`"${account.id}" needs usage credits for ${account.models[tier]?.model}. Using ${modelSpec.model} (tier=${model_tier}).`);
    }
    if (!process.env["HUNGRY_AGENTS_QUIET"]) {
      const model = modelSpec.model ? `, model=${modelSpec.model}` : "";
      log(`Leased "${account.id}" (${account.cli}, tier=${tier}${model}, lease=${leaseId.slice(0, 8)})`);
    }
    const current = attempt(readLease) ?? lastRead;
    const { env, finalArgv } = prepareSessionLaunchConfig({
      account,
      modelSpec,
      lease: current,
      handoffFilePath: handoffPath,
      userArgv: [...userArgv, ...nameArgs(account.cli, current.session_name, headless)],
      paths,
      baseEnv: sessionEnv,
      config,
    });
    if (account.cli === "codex") {
      await trustCodexHooks(binary, env).catch((err: Error) =>
        log(`Codex hooks are not trusted, so rollover is off (${err.message}). Trust them with /hooks.`),
      );
    }
    const running = spawn(...commandFor(binary, finalArgv), { stdio: "inherit", env });
    child = running;
    const { pid } = running;
    if (pid) {
      const harness = { pid, started: startOf(pid) };
      attempt(() => store.updateLease(leaseId, (l) => {
        l.harness = harness;
      }));
    }
    return new Promise((resolve, reject) => {
      let stopped = false;
      let recheckAt = 0;
      const look = (): void => {
        const current = readLease();
        if (stopped || !current || !isRotationDue(current, Date.now(), handoffPath)) return;
        // A headless run ends by itself when its turn does; only unstick it.
        if (headless && current.turn_ended_at_ms) return;
        if (!current.move_requested) {
          if (Date.now() < recheckAt) return;
          if (hasReported(paths, leaseId)) {
            recheckAt = Date.now() + REPORTED_RECHECK_MS;
            return;
          }
        }
        stopped = true;
        stopHarness(running, "SIGTERM");
      };
      const watch = setInterval(() => attempt(look), WATCH_MS);
      const naming = setInterval(() => attempt(() => syncWindowName(store, leaseId)), NAME_MS);
      const done = (): void => {
        clearInterval(naming);
        clearInterval(watch);
        child = null;
        attempt(() => store.updateLease(leaseId, (l) => {
          delete l.harness;
        }));
      };
      running.on("error", (err) => {
        done();
        reject(err);
      });
      running.on("close", (code) => {
        done();
        resolve({ code, stopped });
      });
    });
  };

  // `open --cli` or `agy` picks where to start; a later move may go anywhere.
  const task = readSessionTask(cli, userArgs);
  const maxMoves = Number(process.env["HUNGRY_AGENTS_MAX_ROLLOVERS"] ?? Infinity);
  delete sessionEnv["HUNGRY_AGENTS_MAX_ROLLOVERS"];
  let binary = realBinary;
  let argv = userArgs;

  for (let moves = 0; ; moves++) {
    const { code, stopped } = await runHarness(binary, argv, task.headless);
    if (stopped) restoreTerminal();
    const latest = attempt(readLease) ?? lastRead;
    const move = !stoppedBySignal && hasMoreToDo(latest, stopped, task, store);
    attempt(() => ensureFallbackHandoffOnExit(store, latest));
    if (!move) {
      if (stopped && !stoppedBySignal) log(`Out of quota and the task is finished, so this session has ended. To carry on: hungry-agents resume-session ${latest.harness_session_id ?? "<session-id>"}`);
      return finish(code ?? 0);
    }
    if (moves >= maxMoves) return finish(EXIT_QUOTA_ROLLOVER);

    const next = await moveSession({ config, store, tier, task, lease: latest, graceCalls }).catch(logOnce);
    if (!next) {
      log(`Cannot move this session; the handoff is at ${handoffPath}. Run "hungry-agents status" to see why.`);
      return finish(EXIT_QUOTA_ROLLOVER);
    }
    lastRead = next.lease;
    ({ placement, binary, argv } = next);
    if (next.transcript) sessionEnv["HUNGRY_AGENTS_IMPORT_CONTEXT_FILE"] = next.transcript;
    else delete sessionEnv["HUNGRY_AGENTS_IMPORT_CONTEXT_FILE"];
  }
}

runSession().catch((err) => {
  log(`Session error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
