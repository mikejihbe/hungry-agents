import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { loadConfig } from "../config/schema.js";
import { ensureFallbackHandoffOnExit } from "../handoff/fallback.js";
import { captureNativeAdd, isMcpAdd } from "../mcp/capture.js";
import { ATTACH_CHILD_ENV, attachChildSession } from "../orchestration/attach.js";
import { type HungryPaths, resolveHungryPaths } from "../paths.js";
import { describeCandidates, waitForAccount } from "../scheduler/recovery.js";
import { routeWorkForTier } from "../session/routed-launcher.js";
import {
  EXIT_QUOTA_ROLLOVER,
  exportTranscript,
  hasReported,
  heldAccounts,
  isQuotaSpent,
  isRotationDue,
  pickRequestedMove,
  leaveAccount,
  moveLease,
  notifyParent,
  readSessionTask,
  rotatedArgs,
  rotationPrompt,
  droppedFlags,
  withDroppedFlags,
} from "../session/rotation.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  type AccountSpec,
  CAPABILITY_TIERS,
  type CapabilityTier,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  type HarnessId,
  type HungryConfig,
  type LeaseRecord,
  type ModelTierSpec,
  resolveHarnessIdForBinaryName,
} from "../types.js";
import { prepareSessionLaunchConfig } from "./profile-setup.js";
import { buildPathWithoutShims, resolveUpstreamBinary } from "./resolve-binary.js";

const WATCH_MS = 1_000;
const KILL_AFTER_MS = 5_000;

const log = (line: string): void => {
  process.stderr.write(`[hungry-agents] ${line}\n`);
};

/** Puts a terminal back after we stop a full-screen harness under it. */
function restoreTerminal(): void {
  if (!process.stdin.isTTY) return;
  process.stdout.write("\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[<u\x1b[?25h\x1b[0m\n");
  spawnSync("stty", ["sane"], { stdio: ["inherit", "ignore", "ignore"] });
}

/** First arguments that manage the CLI itself instead of starting an agent session. */
const ADMIN_SUBCOMMANDS = new Set([
  "-v", "version", "help", "login", "logout", "auth", "mcp", "plugin", "plugins", "usage", "doctor",
  "update", "upgrade", "install", "completions", "inspect", "models", "agents", "sessions",
  "conversations", "leader", "du", "disk-usage", "purge", "setup-token",
  // cursor-agent
  "status", "whoami", "ls", "team", "about", "create-chat", "generate-rule", "rule", "bedrock",
  "worker", "install-shell-integration", "uninstall-shell-integration",
]);

function startsSession(argv: string[]): boolean {
  return !ADMIN_SUBCOMMANDS.has(argv[0] ?? "") && !argv.some((a) => ["--help", "-h", "--version"].includes(a));
}

/** Which CLI this shim stands in for: `--shim-cli <id> --`, or the name it was run as. */
function detectInvokedCli(argv: string[]): { cli: HarnessId; forwardedArgs: string[] } {
  if (argv[0] === "--shim-cli" && argv[1]) {
    const cli = argv[1] as HarnessId;
    if (!HARNESS_IDS.includes(cli)) throw new Error(`Unsupported shim CLI "${cli}"`);
    return { cli, forwardedArgs: argv.slice(argv[2] === "--" ? 3 : 2) };
  }
  const invokedName = basename(process.argv[1] ?? "")
    .replace(/\.(cmd|ps1|exe|mjs|js)$/i, "")
    .toLowerCase();
  const cli = HARNESS_IDS.find((id) => id === invokedName) ?? resolveHarnessIdForBinaryName(invokedName);
  if (cli) return { cli, forwardedArgs: argv };
  throw new Error(
    `Cannot infer target CLI from argv0 "${invokedName}". Pass --shim-cli <${HARNESS_IDS.join("|")}>.`,
  );
}

/** Runs the real CLI as if we were not here. */
function passThrough(binary: string, args: string[], env: NodeJS.ProcessEnv, paths: HungryPaths): void {
  spawn(binary, args, { stdio: "inherit", env }).on("exit", async (code) => {
    if (code === 0 && isMcpAdd(args)) {
      process.stderr.write(`${await captureNativeAdd(paths, args)}\n`);
    }
    process.exit(code ?? 0);
  });
}

interface Placement {
  account: AccountSpec;
  modelSpec: ModelTierSpec;
}

/** The account the launcher asked for, or the best one that has quota. */
async function placeSession(
  config: HungryConfig,
  store: FsStateStore,
  cli: HarnessId,
  tier: CapabilityTier,
): Promise<Placement> {
  const forced = config.accounts.find((a) => a.id === process.env.HUNGRY_AGENTS_FORCE_ACCOUNT && a.cli === cli);
  const forcedSpec = forced?.models[tier];
  if (forced && forcedSpec) return { account: forced, modelSpec: forcedSpec };

  const routing = await routeWorkForTier(config, store, store.paths, { cli, tier });
  const { chosen } = routing;
  if (!chosen) {
    log(
      `No eligible "${cli}" account available for tier "${tier}":${describeCandidates(routing)}\n` +
        `Tip: Run "hungry-agents status" or "hungry-agents dispatch --tier ${tier}" to route across other harnesses.`,
    );
    process.exit(EXIT_QUOTA_ROLLOVER);
  }
  return { account: config.accounts.find((a) => a.id === chosen.account_id)!, modelSpec: chosen.model_spec };
}

/** Records the session, and passes its id to whoever launched it. */
function openLease(
  store: FsStateStore,
  { account, modelSpec }: Placement,
  tier: CapabilityTier,
  graceCalls: number,
  sessionEnv: NodeJS.ProcessEnv,
): LeaseRecord {
  const resumedLeaseId = process.env.HUNGRY_AGENTS_RESUME_LEASE;
  const lease = store.createLease({
    parent_lease_id: process.env.HUNGRY_AGENTS_PARENT_LEASE_ID ?? resumedLeaseId ?? null,
    account_id: account.id,
    cli: account.cli,
    tier,
    model_id: modelSpec.model ?? null,
    pid: process.pid,
    worktree_path: process.cwd(),
    grace_remaining: graceCalls,
  });
  const rexBlock = process.env.REX_BLOCK?.trim();
  if (rexBlock) {
    store.updateLease(lease.lease_id, (l) => {
      l.rex_block = rexBlock;
    });
  }

  // Only a resume takes over a handoff; a child must leave its parent's alone.
  if (resumedLeaseId) {
    store.claimLeaseHandoff(resumedLeaseId, lease.lease_id);
    delete sessionEnv.HUNGRY_AGENTS_RESUME_LEASE;
  }
  if (process.env[ATTACH_CHILD_ENV]) {
    // One launch only: sessions started from inside this one must not re-attach.
    delete process.env[ATTACH_CHILD_ENV];
    delete sessionEnv[ATTACH_CHILD_ENV];
    try {
      attachChildSession(store, store.paths, lease);
    } catch (err) {
      log(`Could not attach to parent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (process.env.HUNGRY_AGENTS_LEASE_OUT_FILE) {
    try {
      writeFileSync(process.env.HUNGRY_AGENTS_LEASE_OUT_FILE, lease.lease_id, "utf8");
    } catch {
      // The launcher times out and says so.
    }
  }
  return lease;
}

async function runShim(): Promise<void> {
  const depth = Number(process.env.HUNGRY_AGENTS_SHIM_DEPTH ?? "0");
  if (depth >= 2) {
    log("Fatal: recursive shim loop detected (HUNGRY_AGENTS_SHIM_DEPTH >= 2).");
    process.exit(1);
  }
  const { cli, forwardedArgs } = detectInvokedCli(process.argv.slice(2));
  process.title = `ha:${cli}`;
  const paths = resolveHungryPaths();
  const upstreamBinary = (id: HarnessId) => resolveUpstreamBinary(HARNESS_BINARY_NAMES[id], paths.shimsDir);
  const realBinary = upstreamBinary(cli);
  if (!realBinary) {
    log(`Upstream binary "${HARNESS_BINARY_NAMES[cli]}" not found on PATH (excluding ${paths.shimsDir}).`);
    process.exit(127);
  }
  const sessionEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HUNGRY_AGENTS_SHIM_DEPTH: String(depth + 1),
    PATH: buildPathWithoutShims(paths.shimsDir, process.env.PATH ?? ""),
  };

  const config = loadConfig(paths);
  if (!config.accounts.some((a) => a.enabled && a.cli === cli)) {
    // Nobody registered this CLI, so its sessions are not ours to manage.
    delete sessionEnv.HUNGRY_AGENTS_ACCOUNT_ID;
    delete sessionEnv.HUNGRY_AGENTS_LEASE_ID;
    delete sessionEnv.HUNGRY_AGENTS_HANDOFF_FILE;
    delete sessionEnv.HUNGRY_AGENTS_TIER;
    return passThrough(realBinary, forwardedArgs, sessionEnv, paths);
  }
  if (!startsSession(forwardedArgs)) return passThrough(realBinary, forwardedArgs, sessionEnv, paths);

  const store = new FsStateStore(paths);
  const graceCalls = config.defaults.wrap_up_grace_calls;
  const tier =
    CAPABILITY_TIERS.find((t) => t === process.env.HUNGRY_AGENTS_TIER) ?? config.defaults.default_tier;
  let placement = await placeSession(config, store, cli, tier);
  const lease = openLease(store, placement, tier, graceCalls, sessionEnv);
  const leaseId = lease.lease_id;
  const handoffPath = store.handoffFilePath(leaseId);

  const finish = (exitCode: number, recordedCode = exitCode): never => {
    store.updateLease(leaseId, (l) => {
      l.state = "EXITED";
      l.ended_at_ms = Date.now();
      l.exit_code = recordedCode;
    });
    process.exit(exitCode);
  };

  let child: ReturnType<typeof spawn> | null = null;
  let stoppedBySignal = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    if (signal === "SIGHUP" && process.platform === "win32") continue;
    process.on(signal, () => {
      stoppedBySignal = true;
      // Between accounts there is no harness to pass it to.
      if (!child) finish(130, EXIT_QUOTA_ROLLOVER);
      else if (!child.killed) child.kill(signal);
    });
  }

  /** Runs one harness until it exits, stopping it once the session should move. */
  const runHarness = (
    binary: string,
    userArgv: string[],
    headless: boolean,
  ): Promise<{ code: number | null; stopped: boolean }> => {
    const { account, modelSpec } = placement;
    if (!process.env.HUNGRY_AGENTS_QUIET) {
      const model = modelSpec.model ? `, model=${modelSpec.model}` : "";
      log(`Leased "${account.id}" (${account.cli}, tier=${tier}${model}, lease=${leaseId.slice(0, 8)})`);
    }
    const { env, finalArgv } = prepareSessionLaunchConfig({
      account,
      modelSpec,
      lease: store.getLease(leaseId) ?? lease,
      handoffFilePath: handoffPath,
      userArgv,
      paths,
      baseEnv: sessionEnv,
    });
    const running = spawn(binary, finalArgv, { stdio: "inherit", env });
    child = running;
    return new Promise((resolve, reject) => {
      let stopped = false;
      let killTimer: NodeJS.Timeout | undefined;
      const watch = setInterval(() => {
        const current = store.getLease(leaseId);
        if (stopped || !current || !isRotationDue(current, Date.now(), handoffPath)) return;
        // A headless run ends by itself when its turn does; only unstick it.
        if (headless && current.turn_ended_at_ms) return;
        if (!current.move_requested && hasReported(paths, leaseId)) return;
        stopped = true;
        running.kill("SIGTERM");
        killTimer = setTimeout(() => running.kill("SIGKILL"), KILL_AFTER_MS);
      }, WATCH_MS);
      const done = (): void => {
        clearInterval(watch);
        clearTimeout(killTimer);
        child = null;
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
  const task = readSessionTask(cli, forwardedArgs);
  const maxMoves = Number(process.env.HUNGRY_AGENTS_MAX_ROLLOVERS ?? Infinity);
  delete sessionEnv.HUNGRY_AGENTS_MAX_ROLLOVERS;
  let binary = realBinary;
  let argv = forwardedArgs;

  for (let moves = 0; ; moves++) {
    const { code, stopped } = await runHarness(binary, argv, task.headless);
    if (stopped) restoreTerminal();
    const latest = store.getLease(leaseId) ?? lease;
    const spent = isQuotaSpent(latest);
    const requested = latest.move_requested === true;
    const move =
      !stoppedBySignal &&
      (stopped || spent || (task.headless && requested)) &&
      (requested || !hasReported(paths, leaseId));
    ensureFallbackHandoffOnExit(store, latest);
    if (!move) return finish(code ?? 0);
    if (moves >= maxMoves) return finish(EXIT_QUOTA_ROLLOVER);

    const transcript = exportTranscript(config, paths, latest);
    const prompt = rotationPrompt(task, handoffPath, transcript, spent);
    const left = leaveAccount(store, leaseId) ?? latest;
    log(`Handing off from "${left.account_id}"; moving this session to another account.`);

    const route = () => routeWorkForTier(config, store, paths, { tier, emitScope: false });
    const waitForQuota = () =>
      waitForAccount({
        config,
        route,
        pick: (eligible) => eligible.find((c) => c.cli === left.cli),
        heldUntil: heldAccounts(left),
        log,
        onWait: (recovery) =>
          notifyParent(
            paths,
            leaseId,
            `Out of quota and waiting; next check at ${new Date(recovery.atMs).toISOString()}. Not finished and not hung.`,
          ),
      });
    const candidate =
      requested && !spent
        ? pickRequestedMove((await route()).candidates, left, heldAccounts(left))
        : (await waitForQuota()).candidate;
    const nextBinary = candidate && upstreamBinary(candidate.cli);
    if (!nextBinary) {
      log(`Cannot move this session; the handoff is at ${handoffPath}. Run "hungry-agents status" to see why.`);
      return finish(EXIT_QUOTA_ROLLOVER);
    }

    const account = config.accounts.find((a) => a.id === candidate.account_id)!;
    placement = { account, modelSpec: candidate.model_spec };
    moveLease(store, leaseId, candidate, graceCalls);
    const dropped = droppedFlags(task, candidate.cli);
    const warning = dropped.length
      ? ` Not enforced on ${candidate.cli}: \`${dropped.join(" ")}\`, from its ${task.cli} launch.`
      : "";
    if (warning) log(warning.trim());
    notifyParent(paths, leaseId, `Moved to ${account.id}.${warning}`);
    binary = nextBinary;
    argv = rotatedArgs(task, candidate.cli, withDroppedFlags(prompt, task, candidate.cli));
    if (transcript) sessionEnv.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE = transcript;
    else delete sessionEnv.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE;
  }
}

runShim().catch((err) => {
  log(`Shim error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
