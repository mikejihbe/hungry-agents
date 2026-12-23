import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { loadConfig } from "../config/schema.js";
import {
  ATTACH_CHILD_ENV,
  attachChildSession,
} from "../orchestration/attach.js";
import { ensureFallbackHandoffOnExit } from "../handoff/fallback.js";
import { resolveHungryPaths } from "../paths.js";
import { routeWorkForTier } from "../session/routed-launcher.js";
import { FsStateStore } from "../state/fs-store.js";
import {
  CAPABILITY_TIERS,
  CapabilityTier,
  HARNESS_BINARY_NAMES,
  HARNESS_IDS,
  HarnessId,
  resolveHarnessIdForBinaryName,
} from "../types.js";
import { prepareSessionLaunchConfig } from "./profile-setup.js";
import {
  buildPathWithoutShims,
  resolveUpstreamBinary,
} from "./resolve-binary.js";

export const EXIT_QUOTA_ROLLOVER = 75;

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
    child.on("exit", (code) => process.exit(code ?? 0));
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

  if (parentLeaseId) {
    store.claimLeaseHandoff(parentLeaseId, lease.lease_id);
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

  if (!process.env.HUNGRY_AGENTS_QUIET) {
    process.stderr.write(
      `[hungry-agents] Leased "${chosenAccount.id}" (${cli}, tier=${tier}${chosenModelSpec.model ? `, model=${chosenModelSpec.model}` : ""}, lease=${lease.lease_id.slice(0, 8)})\n`,
    );
  }

  const handoffFilePath = store.handoffFilePath(lease.lease_id);
  const launchCfg = prepareSessionLaunchConfig({
    account: chosenAccount,
    modelSpec: chosenModelSpec,
    lease,
    handoffFilePath,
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
    try {
      const latestLease = store.getLease(lease.lease_id) ?? lease;
      const rolledOver =
        latestLease.state === "FUSED" || latestLease.state === "WRAPPING_UP";
      ensureFallbackHandoffOnExit(store, latestLease);
      store.updateLease(lease.lease_id, (l) => {
        l.state = "EXITED";
        l.ended_at_ms = Date.now();
        l.exit_code = rolledOver ? EXIT_QUOTA_ROLLOVER : (code ?? 0);
      });
      process.exit(rolledOver ? EXIT_QUOTA_ROLLOVER : (code ?? 0));
    } catch {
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
