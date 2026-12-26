import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { loadConfig } from "../config/schema.js";
import {
  ATTACH_CHILD_ENV,
  attachChildSession,
} from "../orchestration/attach.js";
import { ensureFallbackHandoffOnExit } from "../handoff/fallback.js";
import { resolveHungryPaths } from "../paths.js";
import { waitForAccount } from "../scheduler/recovery.js";
import { routeWorkForTier } from "../session/routed-launcher.js";
import {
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
} from "../session/rotation.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  CAPABILITY_TIERS,
  CapabilityTier,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  HarnessId,
  resolveHarnessIdForBinaryName,
} from "../types.js";
import { captureNativeAdd, isMcpAdd } from "../mcp/capture.js";
import { prepareSessionLaunchConfig } from "./profile-setup.js";
import {
  buildPathWithoutShims,
  resolveUpstreamBinary,
} from "./resolve-binary.js";

export const EXIT_QUOTA_ROLLOVER = 75;

const WATCH_MS = 1_000;
const KILL_AFTER_MS = 5_000;

/** Puts a terminal back after we stop a full-screen harness under it. */
function restoreTerminal(): void {
  if (!process.stdin.isTTY) return;
  process.stdout.write(
    "\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[<u\x1b[?25h\x1b[0m\n",
  );
  spawnSync("stty", ["sane"], { stdio: ["inherit", "ignore", "ignore"] });
}

const PASSTHROUGH_FIRST_ARGS = new Set([
  "-v",
  "--version",
  "version",
  "-h",
  "--help",
  "help",
  "login",
  "logout",
  "auth",
  "mcp",
  "plugin",
  "plugins",
  "usage",
  "doctor",
  "update",
  "upgrade",
  "install",
  "completions",
  "inspect",
  "models",
  "agents",
  "sessions",
  "conversations",
  "leader",
  "du",
  "disk-usage",
  "purge",
  "setup-token",
  // cursor-agent administrative subcommands (not agent sessions)
  "status",
  "whoami",
  "ls",
  "team",
  "about",
  "create-chat",
  "generate-rule",
  "rule",
  "bedrock",
  "worker",
  "install-shell-integration",
  "uninstall-shell-integration",
]);

export function isNonSessionPassthroughArgv(argv: string[]): boolean {
  if (argv.length === 0) return false;
  if (
    argv.includes("--help") ||
    argv.includes("-h") ||
    argv.includes("--version")
  ) {
    return true;
  }
  return PASSTHROUGH_FIRST_ARGS.has(argv[0]!);
}

function detectInvokedCli(argv: string[]): {
  cli: HarnessId;
  forwardedArgs: string[];
} {
  if (argv[0] === "--shim-cli" && argv[1]) {
    const cli = argv[1] as HarnessId;
    if (!HARNESS_IDS.includes(cli)) {
      throw new Error(`Unsupported shim CLI "${cli}"`);
    }
    const rest = argv[2] === "--" ? argv.slice(3) : argv.slice(2);
    return { cli, forwardedArgs: rest };
  }

  const invokedName = basename(process.argv[1] ?? "")
    .replace(/\.(cmd|ps1|exe|mjs|js)$/i, "")
    .toLowerCase();
  const inferredCli =
    (HARNESS_IDS.includes(invokedName as HarnessId)
      ? (invokedName as HarnessId)
      : resolveHarnessIdForBinaryName(invokedName)) ?? undefined;
  if (inferredCli) {
    return { cli: inferredCli, forwardedArgs: argv };
  }

  throw new Error(
    `Cannot infer target CLI from argv0 "${invokedName}". Pass --shim-cli <${HARNESS_IDS.join("|")}>.`,
  );
}

async function runShim(): Promise<void> {
  const depth = Number(process.env.HUNGRY_AGENTS_SHIM_DEPTH ?? "0");
  if (depth >= 2) {
    process.stderr.write(
      "[hungry-agents] Fatal: recursive shim loop detected (HUNGRY_AGENTS_SHIM_DEPTH >= 2).\n",
    );
    process.exit(1);
  }

  const { cli, forwardedArgs } = detectInvokedCli(process.argv.slice(2));
  process.title = `ha:${cli}`;
  const paths = resolveHungryPaths();
  const realBinary = resolveUpstreamBinary(
    HARNESS_BINARY_NAMES[cli],
    paths.shimsDir,
  );

  if (!realBinary) {
    process.stderr.write(
      `[hungry-agents] Upstream binary "${HARNESS_BINARY_NAMES[cli]}" not found on PATH (excluding ${paths.shimsDir}).\n`,
    );
    process.exit(127);
  }

  const cleanEnvBase: NodeJS.ProcessEnv = {
    ...process.env,
    HUNGRY_AGENTS_SHIM_DEPTH: String(depth + 1),
    PATH: buildPathWithoutShims(paths.shimsDir, process.env.PATH ?? ""),
  };

  const config = loadConfig(paths);
  const matchingAccounts = config.accounts.filter(
    (a) => a.enabled && a.cli === cli,
  );

  // If user has not registered any accounts for this CLI yet, pass straight through cleanly!
  if (
    isNonSessionPassthroughArgv(forwardedArgs) ||
    matchingAccounts.length === 0
  ) {
    const passEnv: NodeJS.ProcessEnv = { ...cleanEnvBase };
    if (matchingAccounts.length === 0) {
      delete passEnv.HUNGRY_AGENTS_ACCOUNT_ID;
      delete passEnv.HUNGRY_AGENTS_LEASE_ID;
      delete passEnv.HUNGRY_AGENTS_HANDOFF_FILE;
      delete passEnv.HUNGRY_AGENTS_TIER;
    }
    const child = spawn(realBinary, forwardedArgs, {
      stdio: "inherit",
      env: passEnv,
    });
    child.on("exit", async (code) => {
      if (code === 0 && isMcpAdd(forwardedArgs)) {
        process.stderr.write(`${await captureNativeAdd(paths, forwardedArgs)}\n`);
      }
      process.exit(code ?? 0);
    });
    return;
  }

  const store = new FsStateStore(paths);

  const requestedTierEnv = process.env.HUNGRY_AGENTS_TIER as
    | CapabilityTier
    | undefined;
  const tier: CapabilityTier =
    requestedTierEnv && CAPABILITY_TIERS.includes(requestedTierEnv)
      ? requestedTierEnv
      : config.defaults.default_tier;

  const forcedAccountId = process.env.HUNGRY_AGENTS_FORCE_ACCOUNT;

  let chosenAccount = forcedAccountId
    ? config.accounts.find((a) => a.id === forcedAccountId && a.cli === cli)
    : undefined;
  let chosenModelSpec = chosenAccount?.models[tier];

  if (!chosenAccount || !chosenModelSpec) {
    const routing = await routeWorkForTier(config, store, paths, {
      cli,
      tier,
    });

    if (!routing.chosen) {
      const reasons = routing.candidates
        .map(
          (c) => `  - ${c.account_id}: ${c.disqualify_reason ?? "ineligible"}`,
        )
        .join("\n");
      process.stderr.write(
        `[hungry-agents] No eligible "${cli}" account available for tier "${tier}":\n${reasons || "  (no accounts configured for this CLI/tier)"}\n` +
          `Tip: Run "hungry-agents status" or "hungry-agents dispatch --tier ${tier}" to route across other harnesses.\n`,
      );
      process.exit(EXIT_QUOTA_ROLLOVER);
    }

    chosenAccount = config.accounts.find(
      (a) => a.id === routing.chosen!.account_id,
    )!;
    chosenModelSpec = routing.chosen.model_spec;
  }

  const parentLeaseId =
    process.env.HUNGRY_AGENTS_PARENT_LEASE_ID ??
    process.env.HUNGRY_AGENTS_RESUME_LEASE ??
    null;
  const lease = store.createLease({
    parent_lease_id: parentLeaseId,
    account_id: chosenAccount.id,
    cli,
    tier,
    model_id: chosenModelSpec.model ?? null,
    pid: process.pid,
    worktree_path: process.cwd(),
    grace_remaining: config.defaults.wrap_up_grace_calls,
  });
  const rexBlock = process.env.REX_BLOCK?.trim();
  if (rexBlock) {
    store.updateLease(lease.lease_id, (l) => {
      l.rex_block = rexBlock;
    });
  }

  // Only a resume takes over a handoff; a child must leave its parent's alone.
  const resumedLeaseId = process.env.HUNGRY_AGENTS_RESUME_LEASE;
  if (resumedLeaseId) {
    store.claimLeaseHandoff(resumedLeaseId, lease.lease_id);
    delete cleanEnvBase.HUNGRY_AGENTS_RESUME_LEASE;
  }

  if (process.env[ATTACH_CHILD_ENV]) {
    // One launch only: sessions started from inside this one must not re-attach.
    delete process.env[ATTACH_CHILD_ENV];
    delete cleanEnvBase[ATTACH_CHILD_ENV];
    try {
      attachChildSession(store, paths, lease);
    } catch (err) {
      process.stderr.write(
        `[hungry-agents] Could not attach to parent: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  // Allow `dispatch` caller to learn the exact spawned lease_id for per-lease handoff chaining
  if (process.env.HUNGRY_AGENTS_LEASE_OUT_FILE) {
    try {
      writeFileSync(
        process.env.HUNGRY_AGENTS_LEASE_OUT_FILE,
        lease.lease_id,
        "utf8",
      );
    } catch {
      // ignore
    }
  }

  const log = (line: string): void => {
    process.stderr.write(`[hungry-agents] ${line}\n`);
  };
  const announce = (): void => {
    if (process.env.HUNGRY_AGENTS_QUIET) return;
    log(
      `Leased "${chosenAccount!.id}" (${chosenAccount!.cli}, tier=${tier}${chosenModelSpec!.model ? `, model=${chosenModelSpec!.model}` : ""}, lease=${lease.lease_id.slice(0, 8)})`,
    );
  };

  let child: ReturnType<typeof spawn> | null = null;
  let stoppedBySignal = false;
  const forwardSignal = (sig: NodeJS.Signals) => {
    stoppedBySignal = true;
    // Between accounts there is no harness to pass it to.
    if (!child) {
      store.updateLease(lease.lease_id, (l) => {
        l.state = "EXITED";
        l.ended_at_ms = Date.now();
        l.exit_code = EXIT_QUOTA_ROLLOVER;
      });
      process.exit(130);
    }
    if (!child.killed) {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    }
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  if (process.platform !== "win32") {
    process.on("SIGHUP", () => forwardSignal("SIGHUP"));
  }

  /** Runs one harness until it exits, stopping it once the session should move. */
  const runHarness = (
    binary: string,
    argv: string[],
    headless: boolean,
  ): Promise<{ code: number | null; stopped: boolean }> => {
    const launchCfg = prepareSessionLaunchConfig({
      account: chosenAccount!,
      modelSpec: chosenModelSpec!,
      lease: store.getLease(lease.lease_id) ?? lease,
      handoffFilePath: store.handoffFilePath(lease.lease_id),
      userArgv: argv,
      paths,
      baseEnv: cleanEnvBase,
    });
    const running = spawn(binary, launchCfg.finalArgv, {
      stdio: "inherit",
      env: launchCfg.env,
    });
    child = running;
    return new Promise((resolve, reject) => {
      let stopped = false;
      let killTimer: NodeJS.Timeout | undefined;
      const watch = setInterval(() => {
        const current = store.getLease(lease.lease_id);
        const handoffFile = store.handoffFilePath(lease.lease_id);
        if (stopped || !current || !isRotationDue(current, Date.now(), handoffFile)) return;
        // A headless run ends by itself when its turn does; only unstick it.
        if (headless && current.turn_ended_at_ms) return;
        if (!current.move_requested && hasReported(paths, lease.lease_id)) return;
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
  delete cleanEnvBase.HUNGRY_AGENTS_MAX_ROLLOVERS;
  let binary = realBinary;
  let argv = forwardedArgs;

  for (let moves = 0; ; moves++) {
    announce();
    const { code, stopped } = await runHarness(binary, argv, task.headless);
    if (stopped) restoreTerminal();

    const latest = store.getLease(lease.lease_id) ?? lease;
    const move =
      !stoppedBySignal &&
      (stopped || isQuotaSpent(latest) || (task.headless && latest.move_requested)) &&
      (latest.move_requested === true || !hasReported(paths, lease.lease_id));
    ensureFallbackHandoffOnExit(store, latest);

    const finish = (exitCode: number): never => {
      store.updateLease(lease.lease_id, (l) => {
        l.state = "EXITED";
        l.ended_at_ms = Date.now();
        l.exit_code = exitCode;
      });
      process.exit(exitCode);
    };
    if (!move) finish(code ?? 0);
    if (moves >= maxMoves) finish(EXIT_QUOTA_ROLLOVER);

    const transcript = exportTranscript(config, paths, latest);
    const handoffPath = store.handoffFilePath(lease.lease_id);
    const prompt = rotationPrompt(task, handoffPath, transcript, isQuotaSpent(latest));
    const left = leaveAccount(store, lease.lease_id) ?? latest;
    log(`Handing off from "${left.account_id}"; moving this session to another account.`);

    let found: ReturnType<typeof resolveUpstreamBinary> = null;
    const route = () => routeWorkForTier(config, store, paths, { tier, emitScope: false });
    const requested = latest.move_requested === true && !isQuotaSpent(latest);
    const candidate = requested
      ? pickRequestedMove((await route()).candidates, left, heldAccounts(left))
      : (await waitForAccount({
      config,
      route,
      pick: (eligible) => eligible.find((c) => c.cli === left.cli),
      heldUntil: heldAccounts(left),
      log,
      onWait: (recovery) =>
        notifyParent(
          paths,
          lease.lease_id,
          `Out of quota and waiting; next check at ${new Date(recovery.atMs).toISOString()}. Not finished and not hung.`,
        ),
    })).candidate;
    if (candidate) {
      found = resolveUpstreamBinary(HARNESS_BINARY_NAMES[candidate.cli], paths.shimsDir);
    }
    if (!candidate || !found) {
      log(
        `Cannot move this session; the handoff is at ${handoffPath}. Run "hungry-agents status" to see why.`,
      );
      finish(EXIT_QUOTA_ROLLOVER);
    }

    chosenAccount = config.accounts.find((a) => a.id === candidate!.account_id)!;
    chosenModelSpec = candidate!.model_spec;
    moveLease(store, lease.lease_id, candidate!, config.defaults.wrap_up_grace_calls);
    notifyParent(paths, lease.lease_id, `Moved to ${chosenAccount.id}.`);
    binary = found!;
    argv = rotatedArgs(task, candidate!.cli, prompt);
    if (transcript) cleanEnvBase.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE = transcript;
    else delete cleanEnvBase.HUNGRY_AGENTS_IMPORT_CONTEXT_FILE;
  }
}

if (
  process.argv[1] &&
  (process.argv[1].endsWith("shim.mjs") ||
    process.argv[1].endsWith("shim-entry.ts") ||
    HARNESS_IDS.includes(
      basename(process.argv[1])
        .replace(/\.(cmd|ps1|exe|mjs|js)$/i, "")
        .toLowerCase() as HarnessId,
    ))
) {
  runShim().catch((err) => {
    process.stderr.write(
      `[hungry-agents] Shim error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
