import { spawn } from "node:child_process";
import { basename } from "node:path";
import { loadConfig } from "../config/schema.js";
import { StateStore } from "../db/store.js";
import { ensureFallbackHandoffOnExit } from "../handoff/fallback.js";
import { resolveHungryPaths } from "../paths.js";
import { selectAccount } from "../scheduler/engine.js";
import {
  CAPABILITY_TIERS,
  CapabilityTier,
  HARNESS_IDS,
  HarnessId,
} from "../types.js";
import { prepareSessionLaunchConfig } from "./profile-setup.js";
import {
  buildPathWithoutShims,
  resolveUpstreamBinary,
} from "./resolve-binary.js";

export const EXIT_QUOTA_ROLLOVER = 75; // EX_TEMPFAIL — signals clean quota handoff/rollover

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
]);

export function isNonSessionPassthroughArgv(argv: string[]): boolean {
  if (argv.length === 0) return false;
  if (argv.includes("--help") || argv.includes("-h") || argv.includes("--version")) {
    return true;
  }
  const first = argv[0]!;
  return PASSTHROUGH_FIRST_ARGS.has(first);
}

function detectInvokedCli(argv: string[]): {
  cli: HarnessId;
  forwardedArgs: string[];
} {
  // Mode 1: invoked as `node shim.mjs --shim-cli <cli> -- ...args` (used by .cmd/.ps1 & POSIX shims)
  if (argv[0] === "--shim-cli" && argv[1]) {
    const cli = argv[1] as HarnessId;
    if (!HARNESS_IDS.includes(cli)) {
      throw new Error(`Unsupported shim CLI "${cli}"`);
    }
    const rest = argv[2] === "--" ? argv.slice(3) : argv.slice(2);
    return { cli, forwardedArgs: rest };
  }

  // Mode 2: invoked via symlink/binary name (e.g. ~/.local/share/hungry-agents/shims/claude)
  const invokedName = basename(process.argv[1] ?? "")
    .replace(/\.(cmd|ps1|exe|mjs|js)$/i, "")
    .toLowerCase();
  if (HARNESS_IDS.includes(invokedName as HarnessId)) {
    return { cli: invokedName as HarnessId, forwardedArgs: argv };
  }

  throw new Error(
    `Cannot infer target CLI from argv0 "${invokedName}". Pass --shim-cli <claude|grok|agy|opencode>.`,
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
  const paths = resolveHungryPaths();
  const realBinary = resolveUpstreamBinary(cli, paths.shimsDir);

  if (!realBinary) {
    process.stderr.write(
      `[hungry-agents] Upstream binary "${cli}" not found on PATH (excluding ${paths.shimsDir}).\n`,
    );
    process.exit(127);
  }

  const cleanEnvBase: NodeJS.ProcessEnv = {
    ...process.env,
    HUNGRY_AGENTS_SHIM_DEPTH: String(depth + 1),
    PATH: buildPathWithoutShims(paths.shimsDir, process.env.PATH ?? ""),
  };

  // Fast passthrough for administrative / version / help subcommands
  if (isNonSessionPassthroughArgv(forwardedArgs)) {
    const child = spawn(realBinary, forwardedArgs, {
      stdio: "inherit",
      env: cleanEnvBase,
    });
    child.on("exit", (code) => process.exit(code ?? 0));
    return;
  }

  const config = loadConfig(paths);
  const store = new StateStore(paths.dbFile);

  const requestedTierEnv = process.env.HUNGRY_AGENTS_TIER as
    | CapabilityTier
    | undefined;
  const tier: CapabilityTier =
    requestedTierEnv && CAPABILITY_TIERS.includes(requestedTierEnv)
      ? requestedTierEnv
      : config.defaults.default_tier;

  // Support explicit account pinning via HUNGRY_AGENTS_FORCE_ACCOUNT (used by `hungry-agents dispatch` or `login`)
  const forcedAccountId = process.env.HUNGRY_AGENTS_FORCE_ACCOUNT;
  let chosenAccount = forcedAccountId
    ? config.accounts.find((a) => a.id === forcedAccountId && a.cli === cli)
    : undefined;
  let chosenModelSpec = chosenAccount?.models[tier];

  if (!chosenAccount || !chosenModelSpec) {
    const routing = selectAccount(config, store, {
      cli,
      tier,
      worktreePath: process.cwd(),
      surface: "shim",
    });

    if (!routing.chosen) {
      const reasons = routing.candidates
        .map(
          (c) =>
            `  - ${c.account_id}: ${c.disqualify_reason ?? "ineligible"}`,
        )
        .join("\n");
      store.close();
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

  const lease = store.createLease({
    account_id: chosenAccount.id,
    cli,
    tier,
    model_id: chosenModelSpec.model ?? null,
    pid: process.pid,
    worktree_path: process.cwd(),
    orca_handle: process.env.ORCA_TERMINAL_HANDLE ?? null,
    grace_remaining: config.defaults.wrap_up_grace_calls,
  });

  // Claim any pending rollover handoff in this worktree so we track lineage cleanly
  const pendingHandoff = store.getPendingHandoff(process.cwd());
  if (pendingHandoff) {
    store.claimHandoff(pendingHandoff.handoff_id, lease.lease_id);
    process.stderr.write(
      `[hungry-agents] Claimed pending handoff ${pendingHandoff.handoff_path} -> account "${chosenAccount.id}" (${cli}/${tier})\n`,
    );
  } else if (!process.env.HUNGRY_AGENTS_QUIET) {
    process.stderr.write(
      `[hungry-agents] Leased "${chosenAccount.id}" (${cli}, tier=${tier}${chosenModelSpec.model ? `, model=${chosenModelSpec.model}` : ""})\n`,
    );
  }

  store.close();

  const launchCfg = prepareSessionLaunchConfig({
    account: chosenAccount,
    modelSpec: chosenModelSpec,
    lease,
    userArgv: forwardedArgs,
    paths,
    baseEnv: cleanEnvBase,
  });

  const child = spawn(realBinary, launchCfg.finalArgv, {
    stdio: "inherit",
    env: launchCfg.env,
  });

  const forwardSignal = (sig: NodeJS.Signals) => {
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

  child.on("close", (code) => {
    const exitStore = new StateStore(paths.dbFile);
    try {
      const latestLease = exitStore.getLease(lease.lease_id) ?? lease;
      const rolledOver =
        latestLease.state === "FUSED" || latestLease.state === "WRAPPING_UP";
      ensureFallbackHandoffOnExit(exitStore, latestLease);
      exitStore.updateLeaseState(lease.lease_id, "EXITED", {
        exit_code: rolledOver ? EXIT_QUOTA_ROLLOVER : (code ?? 0),
      });
      exitStore.close();
      process.exit(rolledOver ? EXIT_QUOTA_ROLLOVER : (code ?? 0));
    } catch {
      exitStore.close();
      process.exit(code ?? 0);
    }
  });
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
